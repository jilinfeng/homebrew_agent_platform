import { execFile } from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { database, transaction } from "../../database/client.js";
import { RequestError, uuid } from "../request.js";
import { projectFiles, projectPath, readProjectText, writeProjectText } from "./files.js";

const oid = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const gitEnv = { PATH: process.env.PATH, LANG: "C.UTF-8", HOME: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  GIT_AUTHOR_NAME: "Agent Workbench", GIT_AUTHOR_EMAIL: "workbench@localhost",
  GIT_COMMITTER_NAME: "Agent Workbench", GIT_COMMITTER_EMAIL: "workbench@localhost" };

function git(location, args, { input, conflict = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
      "-c", "core.quotePath=false", "-c", "protocol.allow=never", ...location, ...args],
    { env: gitEnv, timeout: 12000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
      if (!error || (conflict && error.code === 1)) resolve({ stdout, conflicted: Boolean(error) });
      else reject(new RequestError(error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "projectTreeTooLarge" : "projectGitFailed", 409));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

function projectRoot({ tenant, workspace_id, id }) {
  if (![tenant, workspace_id, id].every((value) => uuid.test(value ?? ""))) throw new RequestError("notFound", 404);
  return join(resolve(/* turbopackIgnore: true */ process.env.P1_DATA_DIR || ".p1-data"), "projects", tenant, workspace_id, id);
}

const gitRoot = (project) => ["-C", join(projectRoot(project), "files")];
const branchRef = (session) => `refs/heads/workbench-${session}`;
const sessionDir = (project, session) => join(projectRoot(project), "worktrees", session);

export async function getProject(client, workspaceId, id) {
  if (!uuid.test(id ?? "")) throw new RequestError("notFound", 404);
  const { rows: [project] } = await client.query(`
    SELECT id, name, git, workspace_id, workbench_scope.sandbox_tenant() AS tenant
    FROM p5_projects WHERE id = $1 AND workspace_id = $2`, [id, workspaceId]);
  if (!project) throw new RequestError("notFound", 404);
  return project;
}

export async function listProjects(workspaceId) {
  const { rows } = await database().query("SELECT id, name, git FROM p5_projects WHERE workspace_id = $1 ORDER BY name, id", [workspaceId]);
  return rows;
}

export async function createProject(workspaceId, { name, git: useGit = false, files = [] } = {}) {
  if (typeof name !== "string" || !name.trim() || name.length > 100 || typeof useGit !== "boolean" ||
      !Array.isArray(files) || files.length > 16) throw new RequestError("invalidProject", 400);
  let folder;
  try {
    return await transaction(database(), async (client) => {
      const id = randomUUID();
      await client.query("INSERT INTO p5_projects(id, workspace_id, name, git) VALUES ($1, $2, $3, $4)",
        [id, workspaceId, name.trim(), useGit]);
      const project = await getProject(client, workspaceId, id);
      folder = projectRoot(project);
      const directory = join(folder, "files");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      for (const { path, content } of files) await writeProjectText(directory, path, content);
      if (useGit) {
        await git(gitRoot(project), ["init", "-b", "main"]);
        await git(gitRoot(project), ["add", "--all", "--", "."]);
        await git(gitRoot(project), ["commit", "--allow-empty", "-m", "Initialize project"]);
      }
      return { id, name: project.name, git: useGit };
    });
  } catch (error) {
    if (folder) await rm(folder, { force: true, recursive: true });
    throw error;
  }
}

async function rev(location, ref) {
  const { stdout } = await git(location, ["rev-parse", "--verify", ref]);
  const value = stdout.trim();
  if (!oid.test(value)) throw new RequestError("projectGitFailed", 409);
  return value;
}

async function index(project, session) {
  const base = sessionDir(project, session);
  const meta = ["-C", join(base, "git")];
  const { stdout } = await git(meta, ["rev-parse", "--absolute-git-dir"]);
  return [`--git-dir=${stdout.trim()}`, `--work-tree=${join(base, "files")}`];
}

async function projectLock(client, id) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 5158))", [id]);
}

async function sessionLock(client, id) {
  const { rows: [{ held }] } = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1, 1571)) AS held", [id]);
  if (!held) throw new RequestError("busy", 409);
}

export async function initializeProjectChat(client, project, session) {
  if (!project.git) return;
  await projectLock(client, project.id);
  const base = sessionDir(project, session);
  const shared = await rev(gitRoot(project), "HEAD");
  await mkdir(join(base, "files"), { recursive: true, mode: 0o700 });
  const exists = await lstat(join(base, "git", ".git")).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!exists) {
    await git(gitRoot(project), ["worktree", "add", "--no-checkout", "-b", `workbench-${session}`, join(base, "git"), shared]);
  }
  await git(await index(project, session), ["read-tree", "--reset", "-u", shared]);
}

async function projectSession(client, project, session) {
  if (!uuid.test(session ?? "")) throw new RequestError("notFound", 404);
  const { rowCount } = await client.query("SELECT FROM p1_sessions WHERE id = $1 AND project_id = $2 AND workspace_id = $3",
    [session, project.id, project.workspace_id]);
  if (!rowCount) throw new RequestError("notFound", 404);
}

async function recoverDraft(project, session, location) {
  const path = join(sessionDir(project, session), "pending.json");
  const pending = await readFile(path, "utf8").catch((error) => { if (error.code !== "ENOENT") throw error; });
  if (!pending) return;
  const { commit, tree } = JSON.parse(pending);
  if (!oid.test(commit) || !oid.test(tree)) throw new RequestError("projectGitFailed", 409);
  if (await rev(location, "HEAD") === commit) await git(location, ["read-tree", "--reset", "-u", tree]);
  await rm(path);
}

export async function prepareProjectWork(client, run) {
  if (!run.project_id) return;
  const project = await getProject(client, run.workspace_id, run.project_id);
  await projectSession(client, project, run.session_id);
  if (project.git) await recoverDraft(project, run.session_id, await index(project, run.session_id));
  return { git: project.git };
}

export async function projectView(workspaceId, id, session) {
  return transaction(database(), async (client) => {
    const project = await getProject(client, workspaceId, id);
    if (session) {
      await projectSession(client, project, session);
      await sessionLock(client, session);
    }
    const root = join(projectRoot(project), "files");
    let files;
    if (project.git && !session) {
      const { stdout } = await git(gitRoot(project), ["ls-tree", "-r", "--name-only", "-z", "HEAD"]);
      files = stdout.split("\0").filter(Boolean);
    } else {
      if (project.git) await recoverDraft(project, session, await index(project, session));
      files = await projectFiles(project.git ? join(sessionDir(project, session), "files") : root);
    }
    const { rows: chats } = await client.query(
      'SELECT id, title, updated_at AS "updatedAt" FROM p1_sessions WHERE project_id=$1 ORDER BY updated_at DESC LIMIT 100', [id]);
    const { rows: artifacts } = await client.query(`
      SELECT a.id, a.name, a.size, a.format, a.sha256 FROM artifacts a
      JOIN p1_sessions s ON s.id=a.session_id JOIN p1_runs r ON r.id=a.run_id
      WHERE s.project_id=$1 AND r.status='completed' ORDER BY r.created_at DESC, a.position LIMIT 100`, [id]);
    return { id, name: project.name, git: project.git, files, chats, artifacts };
  });
}

export async function projectFile(workspaceId, id, path, session, input) {
  projectPath(path);
  return transaction(database(), async (client) => {
    const project = await getProject(client, workspaceId, id);
    if (session) {
      await projectSession(client, project, session);
      await sessionLock(client, session);
    }
    if (project.git && !session) {
      if (input !== undefined) throw new RequestError("forbidden", 403);
      return { content: (await git(gitRoot(project), ["show", `HEAD:${path}`])).stdout };
    }
    if (project.git) await recoverDraft(project, session, await index(project, session));
    const folder = project.git ? join(sessionDir(project, session), "files") : join(projectRoot(project), "files");
    if (input === undefined) return { content: await readProjectText(folder, path) };
    await projectLock(client, id);
    await writeProjectText(folder, path, input.content);
    return { ok: true };
  });
}

function signed(payload) {
  return createHmac("sha256", process.env.BETTER_AUTH_SECRET).update(payload).digest("base64url");
}

function reviewToken(value) {
  const payload = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${payload}.${signed(payload)}`;
}

function verifyToken(token, scope) {
  if (typeof token !== "string" || token.length > 1200) throw new RequestError("projectReviewChanged", 409);
  const [payload, signature, extra] = token.split(".");
  if (extra || !payload || !signature) throw new RequestError("projectReviewChanged", 409);
  const signatureBytes = Buffer.from(signature);
  const expected = Buffer.from(signed(payload));
  if (signatureBytes.length !== expected.length || !timingSafeEqual(signatureBytes, expected)) {
    throw new RequestError("projectReviewChanged", 409);
  }
  const review = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  if (review.scope !== scope || Date.now() >= review.until ||
      !["draft", "target", "base", "tree", "snapshot"].every((key) => oid.test(review[key]))) {
    throw new RequestError("projectReviewChanged", 409);
  }
  return review;
}

async function mergeTree(location, target, snapshot) {
  if (target === snapshot) return { tree: await rev(location, `${target}^{tree}`), conflicts: [] };
  const { stdout, conflicted } = await git(location, ["merge-tree", "--write-tree", "--name-only", target, snapshot], { conflict: true });
  const [tree, ...lines] = stdout.trimEnd().split("\n");
  if (!oid.test(tree)) throw new RequestError("projectGitFailed", 409);
  const conflicts = conflicted ? lines.slice(0, lines.indexOf("") < 0 ? lines.length : lines.indexOf("")) : [];
  if (conflicted && !conflicts.length) throw new RequestError("projectGitFailed", 409);
  return { tree, conflicts };
}

async function updateDraft(project, session, location, commit, tree, updates) {
  const path = join(sessionDir(project, session), "pending.json");
  await writeFile(path + ".tmp", JSON.stringify({ commit, tree }), { mode: 0o600 });
  await rename(path + ".tmp", path);
  await git(location, ["update-ref", "--stdin"], { input: updates.join("\n") + "\n" });
  await recoverDraft(project, session, location);
}

export async function projectMerge(workspaceId, id, session, action, input) {
  return transaction(database(), async (client) => {
    const project = await getProject(client, workspaceId, id);
    if (!project.git) throw new RequestError("invalidProject", 400);
    await projectSession(client, project, session);
    await sessionLock(client, session);
    const { rowCount: pending } = await client.query("SELECT FROM p1_runs WHERE session_id=$1 AND status='running' AND approval IS NOT NULL", [session]);
    if (pending) throw new RequestError("busy", 409);
    await projectLock(client, id);
    const location = await index(project, session);
    await recoverDraft(project, session, location);
    await projectFiles(join(sessionDir(project, session), "files"), true);
    await git(location, ["add", "--all", "--", "."]);
    const draft = (await git(location, ["write-tree"])).stdout.trim();
    const base = await rev(location, "HEAD");
    const shared = gitRoot(project);
    const target = await rev(shared, "HEAD");
    const scope = `${workspaceId}/${id}/${session}`;
    if (action === "confirm") {
      const approved = verifyToken(input.token, scope);
      if (approved.target !== target || approved.base !== base || approved.draft !== draft) {
        throw new RequestError("projectReviewChanged", 409);
      }
      if (approved.tree === await rev(location, `${target}^{tree}`)) return { merged: target };
      const commit = (await git(location, ["commit-tree", approved.tree, "-p", target, "-p", approved.snapshot,
        "-m", "Merge reviewed workbench changes"])).stdout.trim();
      const { stdout: reference } = await git(shared, ["symbolic-ref", "HEAD"]);
      await getProject(client, workspaceId, id);
      await updateDraft(project, session, location, commit, approved.tree,
        [`update ${reference.trim()} ${commit} ${target}`, `update ${branchRef(session)} ${commit} ${base}`]);
      return { merged: commit };
    }
    const snapshot = (await git(location, ["commit-tree", draft, "-p", base, "-m", "Workbench draft"])).stdout.trim();
    const { tree, conflicts } = await mergeTree(location, target, snapshot);
    if (action === "sync") {
      if (input?.target !== target) throw new RequestError("projectReviewChanged", 409);
      await getProject(client, workspaceId, id);
      await updateDraft(project, session, location, target, tree, [
        `create refs/workbench/drafts/${session}/${randomUUID()} ${snapshot}`,
        `update ${branchRef(session)} ${target} ${base}`,
      ]);
      return { target, conflicts };
    }
    if (conflicts.length) return { target, conflicts };
    const { stdout: diff } = await git(location, ["diff", "--no-ext-diff", "--no-textconv", "--full-index", "--binary", target, tree, "--"]);
    return { target, conflicts, diff, token: reviewToken({ scope, base, target, draft, snapshot, tree, until: Date.now() + 900000 }) };
  });
}

// Offline only. Export requests to a test runner or score its captured choices.
// No credentials, network calls, user data, or production memory writes.
import { readFile } from "node:fs/promises";
import { semanticActions, semanticGroups, semanticRequest } from "../src/capabilities/memory-semantic.js";
import { candidate } from "../src/capabilities/memory-extraction.js";

const pairs = [
  ["篇幅","答复力求精炼","以后说话简短些"],
  ["结构","结论置顶","以后把最终判断放开头"],
  ["语言","请用中文沟通","今后以汉语交流"],
  ["配图","答复避免使用表情符号","以后回复省去emoji"],
  ["配色","界面选暗色","以后网页默认走深色系"],
  ["气温","天气预报用摄氏度","以后气象播报标成摄氏刻度"],
  ["距离","路程按公里标注","以后出行长度统一用千米"],
  ["开支","消费以人民币计","以后花销统一记成元"],
  ["字体","排版采用无衬线体","以后正文选黑体风格"],
  ["顺序","数据由高至低排列","以后结果默认降序"],
  ["行程","出差首选高铁","以后商务旅行优先高速铁路"],
  ["住宿","酒店要安静","以后订房挑隔音好的"],
  ["饮食","餐食选择纯素","以后就餐只选植物性食品"],
  ["早餐","早饭喜欢清淡","以后晨间第一餐少油少盐"],
  ["饮料","喝茶只选无糖","以后茶饮保持零甜度"],
  ["材质","贴身衣物只用全棉","以后内搭选纯棉面料"],
  ["颜色","大衣倾向暗色系","以后长款外套选深色"],
  ["运动","锻炼一般安排在清晨","今后健身放在早上"],
  ["时区","日程采用北京时间","以后安排活动都按东八区"],
  ["分支","主干仅接收合并请求","以后进入主线都走PR"],
  ["格式","数据文件采用逗号分隔","以后导出默认CSV"],
  ["日志","记录保留一周","以后流水存七天"],
  ["版本","发版按语义化规范编号","以后发布采用SemVer"],
  ["命名","标识符使用蛇形写法","以后变量名用小写单词加下划线"],
  ["依赖","包管理统一使用pnpm","以后安装库默认走PNPM"],
  ["修改","优先提供最小差异","以后改动尽量局限在必要范围"],
  ["验收","交付前跑完测试","以后提交之前先完成用例验证"],
  ["举例","说明要附上实际案例","以后解释请带具体示范"],
  ["翻译","译文尽量口语化","以后外语转换追求日常表达"],
  ["金额","价格保留两位小数","以后报价精确到分"],
];
const cases = [];
for (const [i,[title,content,paraphrase]] of pairs.entries()) {
  const related = {id:"expected",title,content,sourceRun:"old",kind:"preference",revision:1};
  const distractor = {...related,id:"other",title:"字号",content:"文档标题使用大号字"};
  const notes = i%2 ? [related,distractor] : [distractor,related];
  cases.push({prompts:[paraphrase],notes,expected:"REINFORCE"});
  cases.push({prompts:["以后"+title+"方面"+content],notes:[distractor],expected:"ADD"});
  cases.push({prompts:["这次"+title+"方面"+content],notes,expected:"IGNORE"});
}
for (const topic of ["图表","导航","卡片","标题","页眉","网页","边栏","底色","链接","按钮"]) {
  cases.push({prompts:["以后"+topic+"用红色","以后"+topic+"用蓝色"],notes:[],expected:"CONFLICT"});
}
const mode = process.argv[2];
const responses = mode === "score" ? JSON.parse(await readFile(process.argv[3],"utf8")) : {};
let sent=0, baseline=0, correct=0, wrong=0, invalid=0, matched=0;
for (const [id,{prompts,notes,expected}] of cases.entries()) {
  const rows = prompts.map((prompt,i) => ({prompt,created_at:new Date(i),run_id:i,session_id:i}));
  baseline += Number(prompts.some((p) => candidate(p,true)));
  const plan = semanticRequest("qwen","offline",semanticGroups(rows,true),notes);
  if (!plan) continue;
  sent++;
  if (mode === "export") {
    console.log(JSON.stringify({id, request:JSON.parse(plan.body)}));
    continue;
  }
  if (mode !== "score") continue;
  try {
    const writes = semanticActions(responses[id],plan);
    const ok = writes.length===1 && (expected==="ADD" && !writes[0].id ||
      expected==="REINFORCE" && writes[0].id==="expected" && writes[0].content===notes.find((m) => m.id==="expected").content);
    if (ok) {
      correct++;
      if (expected==="REINFORCE") matched++;
    } else wrong+=writes.length;
  } catch { invalid++; }
}
if (mode !== "export") {
  const positives = cases.filter((c) => ["ADD","REINFORCE"].includes(c.expected)).length;
  const score = mode === "score" ? {correct,wrong,invalid,missed:positives-correct,
    precision:correct/(correct+wrong||1),recall:correct/positives,matched:matched/pairs.length} : null;
  console.log({synthetic:cases.length,baselineEligible:baseline,semanticEligible:sent,score});
  if (score && (invalid || score.precision<0.95 || score.recall<0.85 || score.matched<0.85)) process.exitCode=1;
}

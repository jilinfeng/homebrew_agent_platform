export async function observeConnector(client, name, succeeded) {
  await client.query("SELECT workbench_scope.observe_connector($1,$2)", [name, succeeded])
    .catch((error) => console.error("Connector observation failed", error.code || error.name));
}

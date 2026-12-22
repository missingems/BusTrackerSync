const fs = require("node:fs");
const path = require("node:path");
const { build } = require("./connectorFixture");

build().then((built) => {
  const file = path.join(__dirname, "..", "fixtures", "connector-output.json");
  fs.writeFileSync(file, `${JSON.stringify(built, null, 2)}\n`);
  console.log(`wrote ${file}`);
});

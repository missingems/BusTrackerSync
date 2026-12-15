const { assemble } = require("../../src/aiStops");

const rows = {
  "09037": ["Orchard Stn", "Orchard Blvd", 1.30401, 103.83201],
  "83139": ["Bedok Int", "Bedok Rd", 1.32401, 103.93001],
  "01012": ["Hotel Grand", "Victoria St", 1.29685, 103.85254],
  "01013": ["St. Joseph's Ch", "Victoria St", 1.2977, 103.85322],
  "22222": ["Aft Orchard Rd", "Orchard Rd", 1.3041, 103.8321],
};
const sequences = {
  14: [["09037", "22222"], ["22222", "09037"]],
  174: [["09037", "22222"]],
  99: [["09037", "01012"]],
  8: [["83139", "01012"]],
  7: [["01012", "01013"]],
};

const catalogue = () => assemble(rows, sequences);

module.exports = { catalogue, rows, sequences };

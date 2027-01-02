const colors = require("colors/safe");

const message = "disk full";
const parts = ["a", "b"];

console.log(colors.red("one argument"));
console.log(colors.red("Error:", message));
console.log(colors.red.bold("Error:", message, "code", 28));
console.log(colors.red(...parts));

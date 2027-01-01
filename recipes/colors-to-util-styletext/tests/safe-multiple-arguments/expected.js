const { styleText } = require("node:util");

const message = "disk full";
const parts = ["a", "b"];

console.log(styleText("red", "one argument"));
console.log(styleText("red", ["Error:", message].join(" ")));
console.log(styleText(["red", "bold"], ["Error:", message, "code", 28].join(" ")));
console.log(styleText("red", [...parts].join(" ")));

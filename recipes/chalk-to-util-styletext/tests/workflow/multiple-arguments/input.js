import chalk from "chalk";

const message = "disk full";
const parts = ["a", "b"];

console.log(chalk.red("one argument"));
console.log(chalk.red("Error:", message));
console.log(chalk.red.bold("Error:", message, "code", 28));
console.log(chalk.red(...parts));

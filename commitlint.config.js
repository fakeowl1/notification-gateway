export default {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "subject-case": [0],
    "type-enum": [
      2,
      "always",
      ["build", "chore", "ci", "cd", "docs", "feat", "fix", "perf", "refactor", "revert", "style", "test"],
    ],
  },
};

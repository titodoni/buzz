// Prints the CHANGELOG.md section for one version (default: tauri.conf.json's).
// The release workflow uses it as the GitHub Release body, which the updater
// then shows as "What's new". Fails if the version has no section.
import { readFileSync } from "node:fs"

const version = process.argv[2] ?? JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8")).version
const lines = readFileSync("CHANGELOG.md", "utf8").split("\n")
const start = lines.findIndex((l) => l.trim() === `## ${version}`)
if (start < 0) {
  console.error(`CHANGELOG.md has no "## ${version}" section`)
  process.exit(1)
}
const end = lines.findIndex((l, i) => i > start && l.startsWith("## "))
const body = lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim()
if (!body) {
  console.error(`CHANGELOG.md section ${version} is empty`)
  process.exit(1)
}
console.log(body)

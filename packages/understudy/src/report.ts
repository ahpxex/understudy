/** The scenes of a run as one page to look through: `index.html` in their directory. */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SCENE_FILE, type Scene } from "./scenes";
import { isAlive } from "./session";

export const SCENES_INDEX = "index.html";
/** Says that a directory is one of scenes, and which run fills it. */
const RUN_FILE = "run.json";

/**
 * Empties the scenes' directory for a run of this process and answers it. One
 * with files that no run put there is refused; while another run still fills
 * it, this one gets a directory beside it.
 */
export function startScenes(dir: string): string {
  const run = join(dir, RUN_FILE);
  if (existsSync(dir) && readdirSync(dir).length > 0) {
    if (!existsSync(run)) throw new Error(`${dir} holds other files; name an empty directory for the scenes`);
    if (isAlive(JSON.parse(readFileSync(run, "utf8")) as { pid: number })) {
      return startScenes(`${dir}-${process.pid}`);
    }
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(run, JSON.stringify({ pid: process.pid }));
  return dir;
}

export function scenesIn(dir: string): Scene[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => join(dir, name, SCENE_FILE))
    .filter((file) => existsSync(file))
    .map((file) => JSON.parse(readFileSync(file, "utf8")) as Scene)
    .sort((a, b) => a.time.localeCompare(b.time));
}

const escaped = (text: string): string => text.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);

const STYLE = `
:root { color-scheme: light dark; --line: #d8d4cf; --quiet: #6b6560; }
@media (prefers-color-scheme: dark) { :root { --line: #3a3633; --quiet: #a8a29e; } }
body { font: 14px/1.5 system-ui, sans-serif; max-width: 1200px; margin: 0 auto; padding: 32px 24px; }
h1 { font-size: 20px; } h2 { font-size: 16px; margin: 0; }
section { border-top: 1px solid var(--line); padding: 24px 0; }
p { color: var(--quiet); margin: 4px 0 12px; }
pre { font: 12px/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; margin: 8px 0; }
details pre { max-height: 480px; overflow: auto; }
.apps { display: flex; flex-wrap: wrap; gap: 24px; } .app { flex: 1 1 360px; min-width: 0; }
img { max-width: 100%; max-height: 720px; border: 1px solid var(--line); display: block; }
summary { cursor: pointer; margin-top: 8px; }`;

/** Writes the page over `scenes`, and answers its path. */
export function writeScenesIndex(dir: string, scenes: Scene[]): string {
  const text = (scene: Scene, file: string | undefined, title: string) =>
    file
      ? `<details><summary>${title}</summary><pre>${escaped(readFileSync(join(dir, scene.name, file), "utf8"))}</pre></details>`
      : "";
  const sections = scenes.map((scene) => {
    const apps = scene.apps.map((app) => {
      const image = app.screen && `${encodeURIComponent(scene.name)}/${app.screen}`;
      return `<div class="app">${image ? `<a href="${image}"><img src="${image}" alt="" loading="lazy"></a>` : ""}
${text(scene, app.page, "Page")}${text(scene, app.log, "Log")}${app.missing.map((why) => `<p>${escaped(why)}</p>`).join("")}</div>`;
    });
    return `<section><h2>${escaped(scene.test ?? "Outside a test")}</h2>
<p>${escaped(scene.file)} · ${escaped(new Date(scene.time).toLocaleTimeString())}</p>
<pre>${escaped(scene.error)}</pre><div class="apps">${apps.join("\n")}</div></section>`;
  });
  const file = join(dir, SCENES_INDEX);
  writeFileSync(
    file,
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Failures</title>
<style>${STYLE}</style><h1>${scenes.length} ${scenes.length === 1 ? "failure" : "failures"}</h1>
${sections.join("\n")}\n`,
  );
  return file;
}

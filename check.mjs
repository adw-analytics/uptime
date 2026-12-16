// Uptime check for the Aladwaa services in services.json.
//
// Each service is tried twice (15 s apart) in a run. State lives in GitHub
// issues: a failing service gets an open issue with the "down" label, closed
// when it answers again. Telegram hears about it only when the next run
// (about 5 min later) fails too: one GitHub runner can lose the route to a
// server for a run, and that is not an outage. Then one message when it goes
// down, one when it recovers.
//
// Run locally without GitHub or Telegram:  node check.mjs --dry-run
// Send one Telegram test message and stop:  node check.mjs --test-alert

import { readFile, appendFile } from "node:fs/promises";

const DRY_RUN = process.argv.includes("--dry-run");
const TEST_ALERT = process.argv.includes("--test-alert");
const TIMEOUT_MS = 20_000;
const RETRY_DELAY_MS = 15_000;
const LABEL = "down";
const ALERTED = "alerted"; // added once Telegram was told

const { GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_STEP_SUMMARY, TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } =
  process.env;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One request. Returns null when the response is fine, else what was wrong. */
async function probe(service) {
  let res;
  try {
    res = await fetch(service.url, {
      redirect: "follow",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { "User-Agent": "aladwaa-uptime-check" },
    });
  } catch (e) {
    return e.name === "TimeoutError" ? `no answer in ${TIMEOUT_MS / 1000} s` : `request failed: ${e.cause?.code || e.message}`;
  }
  const body = await res.text();
  if (!res.ok) return `HTTP ${res.status}`;
  if (service.text && !body.includes(service.text)) return `body does not contain "${service.text}"`;
  if (service.json) {
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      return "body is not JSON";
    }
    for (const [key, want] of Object.entries(service.json)) {
      if (data?.[key] !== want) return `${key} is ${JSON.stringify(data?.[key])}, expected ${JSON.stringify(want)}`;
    }
  }
  return null;
}

async function check(service) {
  const started = Date.now();
  let problem = await probe(service);
  if (problem) {
    await sleep(RETRY_DELAY_MS);
    problem = await probe(service);
  }
  return { ...service, up: problem === null, problem, ms: Date.now() - started };
}

async function github(method, path, body) {
  const res = await fetch(`https://api.github.com/repos/${GITHUB_REPOSITORY}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok && !(method === "POST" && path === "/labels" && res.status === 422)) {
    throw new Error(`GitHub ${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  }
  return res.status === 204 ? null : res.json();
}

async function telegram(text) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.warn("TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set: alert not sent");
    return false;
  }
  const token = TELEGRAM_BOT_TOKEN.trim().replace(/^bot/, "");
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID.trim(), text, disable_web_page_preview: true }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    console.log(`Telegram refused the message: HTTP ${res.status} ${body.description || ""}`);
  }
  return res.ok;
}

const issueTitle = (name) => `🔴 ${name} is down`;

function minutesSince(iso) {
  return Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
}

async function main() {
  const file = process.env.SERVICES_FILE || new URL("./services.json", import.meta.url);
  const services = JSON.parse(await readFile(file, "utf8"));
  const results = await Promise.all(services.map(check));

  for (const r of results) {
    console.log(`${r.up ? "UP  " : "DOWN"}  ${r.name.padEnd(24)} ${String(r.ms).padStart(6)} ms  ${r.problem ?? ""}`);
  }

  if (GITHUB_STEP_SUMMARY) {
    const rows = results.map((r) => `| ${r.up ? "✅" : "🔴"} | ${r.name} | ${r.ms} ms | ${r.problem ?? ""} |`);
    await appendFile(GITHUB_STEP_SUMMARY, ["| | Service | Time | Problem |", "|---|---|---|---|", ...rows, ""].join("\n"));
  }

  if (DRY_RUN || !GITHUB_TOKEN || !GITHUB_REPOSITORY) {
    if (!DRY_RUN) console.warn("GITHUB_TOKEN or GITHUB_REPOSITORY not set: no issues or alerts");
    return;
  }

  await github("POST", "/labels", { name: LABEL, color: "d73a4a", description: "Service is down (opened by the uptime check)" });
  await github("POST", "/labels", { name: ALERTED, color: "fbca04", description: "Telegram was alerted" });
  const open = await github("GET", `/issues?state=open&labels=${LABEL}&per_page=100`);
  const openByTitle = new Map(open.map((issue) => [issue.title, issue]));

  for (const r of results) {
    const issue = openByTitle.get(issueTitle(r.name));

    const alerted = issue?.labels.some((label) => label.name === ALERTED);

    if (!r.up && !issue) {
      // First failed run: note it, alert only if the next run fails too.
      await github("POST", "/issues", {
        title: issueTitle(r.name),
        labels: [LABEL],
        body: `**${r.url}**\n\n${r.problem}\n\nFailed one check. Telegram is alerted if the next check fails too; the issue closes when the service answers again.`,
      });
    } else if (!r.up && !alerted) {
      await github("POST", `/issues/${issue.number}/labels`, { labels: [ALERTED] });
      await github("POST", `/issues/${issue.number}/comments`, { body: `Still down: ${r.problem}. Telegram alerted.` });
      await telegram(`🔴 DOWN: ${r.name}\n${r.url}\n${r.problem}\nFailing for about ${minutesSince(issue.created_at)} min.\n\n${issue.html_url}`);
    } else if (r.up && issue) {
      const minutes = minutesSince(issue.created_at);
      if (alerted) {
        await github("POST", `/issues/${issue.number}/comments`, { body: `✅ Back up after about ${minutes} min.` });
        await telegram(`✅ RECOVERED: ${r.name}\nDown for about ${minutes} min.\n${r.url}`);
      } else {
        await github("POST", `/issues/${issue.number}/comments`, { body: "✅ Answered on the next check: a one-off failure, no alert sent." });
      }
      await github("PATCH", `/issues/${issue.number}`, { state: "closed", state_reason: alerted ? "completed" : "not_planned" });
    }
  }
}

if (TEST_ALERT) {
  const sent = await telegram("✅ Uptime monitor test: alerts reach this chat.");
  console.log(sent ? "Test alert sent." : "Test alert NOT sent.");
  process.exitCode = sent ? 0 : 1;
} else {
  await main();
}

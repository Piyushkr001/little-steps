import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Repository Security Hygiene Gate (Phase 4.1)
 *
 * Ensures private verification document artifacts, live environment files,
 * and private key material are NEVER tracked in Git or exposed inside `public/`.
 */
const FORBIDDEN_TRACKED_PATTERNS: Array<{
  label: string;
  test: (filePath: string) => boolean;
}> = [
  {
    label: "Private verification storage artifact (.private-storage/)",
    test: (p) =>
      p === ".private-storage" ||
      p.startsWith(".private-storage/") ||
      p.includes("/.private-storage/"),
  },
  {
    label: "Environment secret file (.env*)",
    test: (p) => {
      const base = path.posix.basename(p);
      if (base === ".env.example" || base === ".env.template") return false;
      return base === ".env" || base.startsWith(".env.");
    },
  },
  {
    label: "Private cryptographic key / certificate material",
    test: (p) => /\.(pem|key|p12|pfx|jks)$/i.test(p) || /(^|\/)id_(rsa|ed25519)(\.pub)?$/i.test(p),
  },
  {
    label: "Verification document placed inside Next.js public/ directory",
    test: (p) =>
      p.startsWith("public/") &&
      /verification[-_]?documents?/i.test(p),
  },
];

export function evaluateTrackedFilesForHygiene(trackedFiles: string[]): {
  ok: boolean;
  violations: Array<{ file: string; reason: string }>;
} {
  const violations: Array<{ file: string; reason: string }> = [];
  for (const rawFile of trackedFiles) {
    const normalized = rawFile.replace(/\\/g, "/").trim();
    if (!normalized) continue;
    for (const rule of FORBIDDEN_TRACKED_PATTERNS) {
      if (rule.test(normalized)) {
        violations.push({ file: normalized, reason: rule.label });
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

export function verifyGitignoreProtectsPrivateStorage(
  gitignorePath = path.resolve(process.cwd(), ".gitignore")
): boolean {
  if (!fs.existsSync(gitignorePath)) return false;
  const content = fs.readFileSync(gitignorePath, "utf8");
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  return lines.some(
    (l) =>
      l === ".private-storage" ||
      l === ".private-storage/" ||
      l === "/.private-storage" ||
      l === "/.private-storage/"
  );
}

function runCli(): void {
  const gitignoreOk = verifyGitignoreProtectsPrivateStorage();
  if (!gitignoreOk) {
    console.error(
      "[REPO HYGIENE FAILED] .gitignore does not exclude .private-storage/."
    );
    process.exit(1);
  }

  let trackedOutput = "";
  try {
    trackedOutput = execFileSync("git", ["ls-files", "-z"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    console.error(
      "[REPO HYGIENE FAILED] Unable to inspect tracked Git files:",
      err instanceof Error ? err.message : String(err)
    );
    process.exit(1);
  }

  const trackedFiles = trackedOutput.split("\0").filter(Boolean);
  const result = evaluateTrackedFilesForHygiene(trackedFiles);

  if (!result.ok) {
    console.error("[REPO HYGIENE FAILED] Forbidden sensitive files tracked in Git:");
    for (const v of result.violations) {
      console.error(`  - ${v.file} (${v.reason})`);
    }
    console.error(
      "\nRemediation (preserves local files on disk): git rm --cached <path>"
    );
    process.exit(1);
  }

  console.log(
    `[REPO HYGIENE PASSED] Checked ${trackedFiles.length} tracked file(s); .private-storage/ is excluded and no secret/private-document artifacts are committed.`
  );
}

const isDirectExecution =
  typeof process !== "undefined" &&
  process.argv[1] &&
  path.resolve(process.argv[1]).endsWith("check-repo-hygiene.ts");

if (isDirectExecution) {
  runCli();
}

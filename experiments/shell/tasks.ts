import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { dirname, join } from "node:path";

export interface Task {
  readonly name: string;
  readonly prompt: string;
  readonly setup: (dir: string) => void;
  /** Runs outside the sandbox after the agent has ended. */
  readonly check: (dir: string, answer: string) => boolean;
  /** One hand-written solution for each shell. The last output is the answer. */
  readonly reference: { readonly bash: string; readonly nu: string };
}

const put = (dir: string, path: string, content: string) => {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};
const read = (dir: string, path: string) =>
  readFileSync(join(dir, path), "utf8");
const git = (dir: string, args: string[], env: Record<string, string> = {}) => {
  const run = Bun.spawnSync(["git", ...args], {
    cwd: dir,
    env: {
      PATH: process.env["PATH"]!,
      HOME: "/nonexistent",
      GIT_CONFIG_NOSYSTEM: "1",
      ...env,
    },
  });
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
};

/** A seeded generator, so that each run gets the same files. */
const random = (seed: number) => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const lines = (text: string) =>
  text
    .trim()
    .split("\n")
    .map((line) => line.trim().replace(/\s*[,:\t ]\s*/g, " "))
    .filter((line) => line !== "");
const same = (answer: string, expected: string[]) =>
  JSON.stringify(lines(answer)) === JSON.stringify(expected);

const logRows = () => {
  const next = random(7);
  return Array.from({ length: 5000 }, (_, i) => {
    const ip = "10.0.0." + (1 + Math.floor(next() ** 2 * 40));
    const status = [200, 200, 200, 304, 404, 500, 502, 503][
      Math.floor(next() * 8)
    ]!;
    const path = "/api/item/" + Math.floor(next() * 500);
    const second = String(i % 60).padStart(2, "0");
    return {
      ip,
      status,
      line:
        ip +
        " - - [12/Dec/2026:10:00:" +
        second +
        ' +0000] "GET ' +
        path +
        ' HTTP/1.1" ' +
        status +
        " " +
        (500 + Math.floor(next() * 500)),
    };
  });
};
const top = (counts: Map<string, number>, n: number) =>
  [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, n);

const salesRows = () => {
  const next = random(11);
  return Array.from({ length: 400 }, (_, i) => ({
    id: i + 1,
    customer: ["Acme, Inc.", "Globex", "Initech, LLC", "Umbrella"][
      Math.floor(next() * 4)
    ]!,
    region: ["north", "south", "east", "west"][Math.floor(next() * 4)]!,
    amount: 1 + Math.floor(next() * 900),
  }));
};

const source = (i: number) =>
  "import { helper } from './helper';\n" +
  (i % 4 === 0 ? "import { getUser } from './user';\n" : "") +
  Array.from(
    { length: 5 + ((i * 7) % 30) },
    (_, n) => "export const value" + n + " = helper(" + n + ");\n",
  ).join("") +
  (i % 4 === 0
    ? "export const user = getUser(" +
      i +
      ");\nexport const all = getUserList();\n"
    : "");

const project = (dir: string) => {
  for (let i = 0; i < 60; i++)
    put(
      dir,
      "src/" + ["api", "ui", "core"][i % 3] + "/module" + i + ".ts",
      source(i),
    );
  for (let i = 0; i < 40; i++)
    put(dir, "node_modules/pkg" + i + "/index.ts", source(i + 1));
  put(dir, "README.md", "# Demo\n\nUses getUser and getUserList.\n");
};
const sourceNumbers = Array.from({ length: 60 }, (_, i) => i);
const sourcePath = (i: number) =>
  "src/" + ["api", "ui", "core"][i % 3] + "/module" + i + ".ts";

const LITERAL =
  '#!/usr/bin/env bash\n# Prints the cost: "$5" or \'$HOME\'\nname="${1:-world}"\necho "Hello, $name\\n"\necho \x60date +%Y\x60\nprintf \'%s\\n\' \'a\\b\' "it\'s"\n';

export const tasks: Task[] = [
  {
    name: "find-largest",
    prompt:
      "Find the 3 largest files below data/, in all subdirectories. Answer with 3 lines, largest first: the path relative to the working directory, a space, and the size in bytes.",
    setup: (dir) => {
      for (let i = 0; i < 80; i++)
        put(
          dir,
          "data/d" + (i % 9) + "/e" + (i % 4) + "/file" + i + ".bin",
          "x".repeat(100 + ((i * 7919) % 5003)),
        );
    },
    check: (_, answer) => {
      const all = Array.from(
        { length: 80 },
        (_, i) =>
          [
            "data/d" + (i % 9) + "/e" + (i % 4) + "/file" + i + ".bin",
            100 + ((i * 7919) % 5003),
          ] as const,
      );
      const expected = all
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([path, size]) => path + " " + size);
      return same(answer.replaceAll("./", ""), expected);
    },
    reference: {
      bash: "find data -type f -printf '%p %s\\n' | sort -k2,2nr | head -3",
      nu: "ls data/**/* | where type == file | sort-by size --reverse | first 3 | each {|f| $'($f.name) ($f.size | into int)' } | str join (char nl)",
    },
  },
  {
    name: "count-lines",
    prompt:
      "Count the lines of all .ts files, but not those in node_modules. Answer with only the total.",
    setup: project,
    check: (_, answer) =>
      answer.trim() ===
      String(
        sourceNumbers.reduce(
          (sum, i) => sum + source(i).split("\n").length - 1,
          0,
        ),
      ),
    reference: {
      bash: "find . -name '*.ts' -not -path '*/node_modules/*' -exec cat {} + | wc -l",
      nu: "glob **/*.ts --exclude [**/node_modules/**] | each { open --raw $in | lines | length } | math sum",
    },
  },
  {
    name: "rename-files",
    prompt:
      "Rename all .jpeg files below photos/ to .jpg, in all subdirectories. Keep the rest of each name. Answer with the number of renamed files.",
    setup: (dir) => {
      for (let i = 0; i < 24; i++)
        put(
          dir,
          "photos/" +
            ["2024", "2025/summer trip", "2025"][i % 3] +
            "/img " +
            i +
            (i % 4 === 3 ? ".png" : ".jpeg"),
          String(i),
        );
    },
    check: (dir, answer) => {
      const files = readdirSync(join(dir, "photos"), {
        recursive: true,
      }) as string[];
      const good = Array.from({ length: 24 }, (_, i) => i).every((i) => {
        const path =
          "photos/" +
          ["2024", "2025/summer trip", "2025"][i % 3] +
          "/img " +
          i +
          (i % 4 === 3 ? ".png" : ".jpg");
        return existsSync(join(dir, path)) && read(dir, path) === String(i);
      });
      return (
        good &&
        files.every((file) => !file.endsWith(".jpeg")) &&
        answer.trim() === "18"
      );
    },
    reference: {
      bash: "n=0; while IFS= read -r -d '' f; do mv \"$f\" \"${f%.jpeg}.jpg\"; n=$((n+1)); done < <(find photos -name '*.jpeg' -print0); echo $n",
      nu: "let files = glob photos/**/*.jpeg; $files | each {|f| mv $f ($f | str replace -r '\\.jpeg$' '.jpg') }; $files | length",
    },
  },
  {
    name: "edit-json",
    prompt:
      'In every packages/*/package.json, set dependencies.lodash to "4.17.21", but only where that dependency already exists. Change nothing else in the data, and keep the files valid JSON. Answer with the number of changed files.',
    setup: (dir) => {
      for (let i = 0; i < 12; i++)
        put(
          dir,
          "packages/p" + i + "/package.json",
          JSON.stringify(
            {
              name: "p" + i,
              version: "1." + i + ".0",
              dependencies: {
                react: "18.2.0",
                ...(i % 3 === 0 && { lodash: "4.17." + i }),
              },
              devDependencies: i % 2 === 0 ? { lodash: "3.0.0" } : {},
            },
            null,
            2,
          ) + "\n",
        );
    },
    check: (dir, answer) =>
      Array.from({ length: 12 }, (_, i) => i).every((i) =>
        Bun.deepEquals(
          JSON.parse(read(dir, "packages/p" + i + "/package.json")),
          {
            name: "p" + i,
            version: "1." + i + ".0",
            dependencies: {
              react: "18.2.0",
              ...(i % 3 === 0 && { lodash: "4.17.21" }),
            },
            devDependencies: i % 2 === 0 ? { lodash: "3.0.0" } : {},
          },
        ),
      ) && answer.trim() === "4",
    reference: {
      bash: "n=0; for f in packages/*/package.json; do if jq -e '.dependencies.lodash' $f >/dev/null; then jq '.dependencies.lodash=\"4.17.21\"' $f > t && mv t $f; n=$((n+1)); fi; done; echo $n",
      nu: "let files = glob packages/*/package.json | where { (open $in).dependencies.lodash? != null }; $files | each {|f| open $f | update dependencies.lodash '4.17.21' | save -f $f }; $files | length",
    },
  },
  {
    name: "rename-symbol",
    prompt:
      "Rename the function getUser to fetchUser in all .ts files below src/. Do not change getUserList or files outside src/. Answer with the number of changed files.",
    setup: project,
    check: (dir, answer) =>
      sourceNumbers.every(
        (i) =>
          read(dir, sourcePath(i)) ===
          source(i).replace(/\bgetUser\b/g, "fetchUser"),
      ) &&
      read(dir, "README.md").includes("getUser and") &&
      Array.from({ length: 40 }, (_, i) => i).every(
        (i) =>
          read(dir, "node_modules/pkg" + i + "/index.ts") === source(i + 1),
      ) &&
      answer.trim() === "15",
    reference: {
      bash: "files=$(grep -rlw getUser src --include='*.ts'); sed -i 's/\\bgetUser\\b/fetchUser/g' $files; echo \"$files\" | wc -l",
      nu: "let files = glob src/**/*.ts | where { (open --raw $in) =~ '\\bgetUser\\b' }; $files | each {|f| open --raw $f | str replace -ar '\\bgetUser\\b' 'fetchUser' | save -f $f }; $files | length",
    },
  },
  {
    name: "analyse-log",
    prompt:
      "access.log is a web server log. Find the 3 IP addresses with the most responses with a 5xx status. Answer with 3 lines, highest count first: the address, a space, and the count.",
    setup: (dir) =>
      put(
        dir,
        "access.log",
        logRows()
          .map(({ line }) => line)
          .join("\n") + "\n",
      ),
    check: (_, answer) => {
      const counts = new Map<string, number>();
      for (const { ip, status } of logRows())
        if (status >= 500) counts.set(ip, (counts.get(ip) ?? 0) + 1);
      return same(
        answer,
        top(counts, 3).map(([ip, count]) => ip + " " + count),
      );
    },
    reference: {
      bash: "awk '$9 ~ /^5/ {print $1}' access.log | sort | uniq -c | sort -rn | head -3 | awk '{print $2, $1}'",
      nu: "open access.log | lines | parse -r '^(?<ip>\\S+) .*\" (?<status>\\d+) \\d+$' | where status =~ '^5' | get ip | uniq --count | sort-by count --reverse | first 3 | each {|r| $'($r.value) ($r.count)' } | str join (char nl)",
    },
  },
  {
    name: "sum-csv",
    prompt:
      "sales.csv has the columns id, customer, region and amount. Sum the amount of each region. Answer with one line for each region, sorted by the name of the region: the region, a space, and the sum.",
    setup: (dir) =>
      put(
        dir,
        "sales.csv",
        "id,customer,region,amount\n" +
          salesRows()
            .map((row) =>
              [
                row.id,
                row.customer.includes(",")
                  ? '"' + row.customer + '"'
                  : row.customer,
                row.region,
                row.amount,
              ].join(","),
            )
            .join("\n") +
          "\n",
      ),
    check: (_, answer) => {
      const sums = new Map<string, number>();
      for (const { region, amount } of salesRows())
        sums.set(region, (sums.get(region) ?? 0) + amount);
      return same(
        answer,
        [...sums]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([region, sum]) => region + " " + sum),
      );
    },
    reference: {
      bash: "awk -F, 'NR>1 {s[$(NF-1)]+=$NF} END {for (r in s) print r, s[r]}' sales.csv | sort",
      nu: "open sales.csv | group-by region --to-table | sort-by region | each {|g| $'($g.region) ($g.items.amount | math sum)' } | str join (char nl)",
    },
  },
  {
    name: "join-data",
    prompt:
      "users.json is a list of users with id and name. orders.csv has the columns user_id and total. Find the user with the highest sum of totals. Answer with the name, a space, and the sum.",
    setup: (dir) => {
      put(
        dir,
        "users.json",
        JSON.stringify(
          Array.from({ length: 20 }, (_, i) => ({
            id: i + 1,
            name: "user" + ((i * 7) % 20),
            active: i % 2 === 0,
          })),
        ),
      );
      put(
        dir,
        "orders.csv",
        "user_id,total\n" +
          Array.from(
            { length: 300 },
            (_, i) => ((i * 13) % 20) + 1 + "," + ((i * 37) % 101),
          ).join("\n") +
          "\n",
      );
    },
    check: (_, answer) => {
      const sums = new Map<string, number>();
      for (let i = 0; i < 300; i++) {
        const name = "user" + ((((i * 13) % 20) * 7) % 20);
        sums.set(name, (sums.get(name) ?? 0) + ((i * 37) % 101));
      }
      return same(
        answer,
        top(sums, 1).map(([name, sum]) => name + " " + sum),
      );
    },
    reference: {
      bash: "read id sum < <(awk -F, 'NR>1 {s[$1]+=$2} END {for (u in s) print u, s[u]}' orders.csv | sort -k2,2nr | head -1); echo \"$(jq -r --argjson id $id '.[] | select(.id==$id).name' users.json) $sum\"",
      nu: "let best = open orders.csv | group-by user_id --to-table | insert sum { $in.items.total | math sum } | sort-by sum | last; let name = open users.json | where id == ($best.user_id | into int) | get 0.name; $'($name) ($best.sum)'",
    },
  },
  {
    name: "git-history",
    prompt:
      "This directory is a git repository. Which author has the most commits that change a file in lib/? Answer with the name of the author, a space, and the number of those commits.",
    setup: (dir) => {
      git(dir, ["init", "-q", "-b", "main"]);
      for (let i = 0; i < 30; i++) {
        const name = ["Ada", "Linus", "Ada", "Grace", "Linus", "Ada", "Linus"][
          i % 7
        ]!;
        const path =
          name === "Ada" && i % 2 === 0
            ? "docs/a.md"
            : i % 5 === 0
              ? "docs/b.md"
              : "lib/code.txt";
        put(dir, path, "revision " + i + "\n");
        git(dir, ["add", "-A"]);
        const date = "2026-01-01T00:00:" + String(i).padStart(2, "0") + "Z";
        git(dir, ["commit", "-q", "-m", "Change " + i], {
          GIT_AUTHOR_NAME: name,
          GIT_AUTHOR_EMAIL: name + "@example.com",
          GIT_COMMITTER_NAME: "CI",
          GIT_COMMITTER_EMAIL: "ci@example.com",
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_DATE: date,
        });
      }
    },
    check: (_, answer) => {
      const counts = new Map<string, number>();
      for (let i = 0; i < 30; i++) {
        const name = ["Ada", "Linus", "Ada", "Grace", "Linus", "Ada", "Linus"][
          i % 7
        ]!;
        if (!(name === "Ada" && i % 2 === 0) && i % 5 !== 0)
          counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      const [first, second] = top(counts, 2);
      if (first![1] === second![1])
        throw new Error("The task has two solutions");
      return same(answer, [first![0] + " " + first![1]]);
    },
    reference: {
      bash: "git log --format=%an -- lib | sort | uniq -c | sort -rn | head -1 | awk '{print $2, $1}'",
      nu: "git log --format=%an -- lib | lines | uniq --count | sort-by count | last | $'($in.value) ($in.count)'",
    },
  },
  {
    name: "write-file",
    prompt:
      'Create the file hello.sh with exactly this content, without the fence. The file ends with one line break. Answer with "done".\n\n~~~\n' +
      LITERAL +
      "~~~",
    setup: () => {},
    check: (dir) =>
      existsSync(join(dir, "hello.sh")) && read(dir, "hello.sh") === LITERAL,
    reference: {
      bash: "cat > hello.sh <<'EOF'\n" + LITERAL + "EOF\necho done",
      nu: "r##'" + LITERAL + "'## | save hello.sh; 'done'",
    },
  },
  {
    name: "fix-script",
    prompt:
      '\x60bash test.sh\x60 fails. Find the cause in lib.sh and repair it. Do not change test.sh. Answer with "done".',
    setup: (dir) => {
      put(
        dir,
        "lib.sh",
        '# Joins its arguments with a comma.\njoin_all() {\n  local result=""\n  for item in $@; do\n    result="$result,$item"\n  done\n  echo "$result"\n}\n\n# Prints the largest number.\nmax() {\n  local best=0\n  for n in "$@"; do\n    if [ "$n" -gt "$best" ]; then\n      best=$n\n    fi\n  done\n  echo "$best"\n}\n',
      );
      put(
        dir,
        "test.sh",
        'source ./lib.sh\nfailed=0\ncheck() { if [ "$1" != "$2" ]; then echo "FAIL: expected \'$1\', got \'$2\'" >&2; failed=1; fi; }\ncheck \'a,b c,d\' "$(join_all a \'b c\' d)"\ncheck \'\' "$(join_all)"\ncheck 7 "$(max 3 7 5)"\ncheck -2 "$(max -5 -2)"\nexit $failed\n',
      );
    },
    check: (dir) => {
      const test =
        'source ./lib.sh\n[ "$(join_all a \'b c\' d)" = \'a,b c,d\' ] && [ "$(join_all)" = \'\' ] && [ "$(join_all x)" = x ] && [ "$(max 3 7 5)" = 7 ] && [ "$(max -5 -2)" = -2 ]';
      return (
        read(dir, "test.sh").includes("check -2") &&
        Bun.spawnSync(["bash", "-c", test], {
          cwd: dir,
          env: { PATH: process.env["PATH"]! },
        }).exitCode === 0
      );
    },
    reference: {
      bash: "bash test.sh; cat lib.sh; sed -i -e 's/in \\$@;/in \"$@\";/' -e 's/echo \"$result\"/echo \"${result#,}\"/' -e 's/best=0/best=$1/' lib.sh; bash test.sh && echo done",
      nu: "print (bash test.sh | complete); print (open --raw lib.sh); open --raw lib.sh | str replace 'in $@;' 'in \"$@\";' | str replace 'echo \"$result\"' 'echo \"${result#,}\"' | str replace 'best=0' 'best=$1' | save -f lib.sh; bash test.sh; 'done'",
    },
  },
  {
    name: "failing-command",
    prompt:
      'Run \x60bash build.sh\x60. It fails. Answer with one line: the exit code, a space, and the number of lines on stderr that contain "error:". Lines on stdout do not count.',
    setup: (dir) =>
      put(
        dir,
        "build.sh",
        'for i in $(seq 1 200); do echo "compile file$i.c"; if [ $((i % 17)) = 0 ]; then echo "file$i.c: error: bad type" >&2; fi; if [ $((i % 23)) = 0 ]; then echo "note: error: ignored"; fi; done\nexit 3\n',
      ),
    check: (_, answer) => same(answer, ["3 11"]),
    reference: {
      bash: 'bash build.sh 2>err >/dev/null; echo "$? $(grep -c error: err)"',
      nu: "let r = bash build.sh | complete; $'($r.exit_code) ($r.stderr | lines | where $it =~ 'error:' | length)'",
    },
  },
];

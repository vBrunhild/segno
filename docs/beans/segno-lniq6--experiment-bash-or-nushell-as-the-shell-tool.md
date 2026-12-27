---
# segno-lniq6
title: 'Experiment: bash or Nushell as the shell tool'
status: completed
type: task
created_at: 2026-12-27T21:23:02Z
updated_at: 2026-12-27T21:23:02Z
parent: segno-9vqd5
---

## Hypothesis

An agent with a `nu` tool solves standard shell tasks as well as an agent with `bash`, at a lower cost.

## Why

Nushell has structured data and one syntax for JSON, CSV and text. This can save commands and tokens. Against it: models saw much more bash than Nushell in their training.

## Setup

The scripts are in `experiments/shell`. The replies of the models, each command and the first 2,000 characters of each output are in `experiments/shell/results`.

| Shell | Program | Tool description |
| --- | --- | --- |
| `bash` | `bash -c` | The rules of the Segno tool, but with a fixed time limit |
| `nu` | `nu --no-config-file -c` | The same text with "Nushell (nu)" |
| `nu-tuned` | `nu --config config.nu --error-style plain -c` | The same text and hints for the syntax. The last value of a command is printed as NUON. |

| Parameter | Value |
| --- | --- |
| Date and commit | 27 December 2026, on top of `f287576` |
| Models | `gpt-6-luna` and `claude-sonnet-5-6` through Radius |
| Prices for 1M tokens (input, output, cache read, cache write) | Luna: $0.10, $0.50, $0.01, $0.125. Sonnet: $2, $10, $0.10, $2.50 |
| Thinking and prompt cache | `medium` and `short` |
| Turns | At most 15 for each run |
| Runs | 12 tasks, 3 shells, 3 repeats, 2 models: 216 runs, 4 at the same time |
| Output | The last 30,000 characters |
| Isolation | bubblewrap without network, a new directory for each run |
| Programs in the sandbox | bash 5.3.20, nu 0.117.0, git 2.56.1, jq 1.8.2, gawk 5.4.1, sed 4.10, grep 3.12, findutils 4.11.0, diffutils 3.12, ripgrep 16.0.0, coreutils 9.12 |
| Not in the sandbox | Python, Perl and Node |
| Host | Intel i5-10210U, Linux 7.3.9, bun 1.4.5 |

The files of each task come from a fixed seed. The prompts, the system prompt, the files, the checks and a hand-written solution for each shell are in `tasks.ts` and `bench.ts`.

| Task | Work |
| --- | --- |
| `find-largest` | Find the 3 largest of 80 files |
| `count-lines` | Count the lines of 60 `.ts` files, without `node_modules` |
| `rename-files` | Rename 18 files in directories with spaces |
| `edit-json` | Change one dependency in 4 of 12 `package.json` files |
| `rename-symbol` | Rename a function in 15 files, but not a function with a similar name |
| `analyse-log` | Find the 3 addresses with the most 5xx responses in 5,000 lines |
| `sum-csv` | Sum a column for each region, with commas in quoted fields |
| `join-data` | Join a JSON file with a CSV file |
| `git-history` | Find the author with the most commits in a directory |
| `write-file` | Write a file with quotes, backslashes and `$` |
| `fix-script` | Repair a bash script until its test passes |
| `failing-command` | Report the exit code and the errors on stderr |

## Run it again

```bash
nix shell --inputs-from . nixpkgs#{bubblewrap,nushell,bash,git,jq,gawk,gnused,gnugrep,findutils,diffutils,ripgrep,coreutils}

bun experiments/shell/free.ts   # test 1, free
bun experiments/shell/fake.ts   # test 2, free
bun experiments/shell/bench.ts --models gpt-6-luna,claude-sonnet-5-6 --runs 1 --max-cost 0.3 --tasks analyse-log   # test 3, paid
bun experiments/shell/bench.ts --models gpt-6-luna,claude-sonnet-5-6 --runs 3 --max-cost 5.9   # test 4, paid
bun experiments/shell/report.ts experiments/shell/results/2026-12-27.jsonl   # the tables below, free
```

`bench.ts` needs `SEGNO_RADIUS_API_KEY`. It writes a new file in `results`. The flags `--models`, `--shells`, `--tasks` and `--runs` select a part. No new run starts after the cost limit, but the runs in progress end.

To compare with this result, keep the tasks, the descriptions and the versions of the programs. `flake.lock` sets the versions, so check them after `nix flake update`. A model can change behind the same name.

## Decision rule

Written before the first paid run: use `nu-tuned` only if it succeeds at least as often as `bash` and costs less for each task, with both models.

## Test 1: hand-written solutions, without a model

Each solution ran 10 times. The table has the median time. All solutions passed.

| Task | bash ms | nu ms | bash characters | nu characters |
| --- | --- | --- | --- | --- |
| find-largest | 7 | 37 | 60 | 137 |
| count-lines | 9 | 40 | 72 | 97 |
| rename-files | 42 | 39 | 127 | 117 |
| edit-json | 62 | 39 | 178 | 191 |
| rename-symbol | 12 | 41 | 113 | 184 |
| analyse-log | 13 | 59 | 98 | 215 |
| sum-csv | 7 | 37 | 82 | 139 |
| join-data | 10 | 37 | 192 | 227 |
| git-history | 13 | 43 | 88 | 102 |
| write-file | 7 | 37 | 175 | 170 |
| fix-script | 16 | 45 | 156 | 235 |
| failing-command | 13 | 43 | 63 | 104 |

Size of the output of one command, in bytes. The start time is one measurement.

| Action | bash | nu | nu-tuned |
| --- | --- | --- | --- |
| Start only | 5 ms | 36 ms | 37 ms |
| List a directory | 1,130 | 1,926 | 1,511 |
| Show 20 rows of a CSV file | 494 | 1,596 | 621 |
| Show a small JSON file | 162 | 420 | 118 |
| Search text with grep or rg | 839 | 839 | 839 |
| Missing file | 37 | 182 | 279 |
| Syntax error | 90 | 314 | 417 |

These times used the `nu` of the host system. The `nu` 0.117.0 from `flake.lock` started in 14 ms, and most solutions took 13 to 23 ms. The sizes were the same. Compare times only with the same build.

- Without a terminal, `nu` cuts a table at 80 columns and hides the other columns.
- `nu -c 'a; b'` prints only the result of `b`.
- `r#'...'#` fails if the text starts with `#`. `r##'...'##` works.

## Test 2: the runner with a local server

`fake.ts` answers with the hand-written solutions. All 36 runs passed. A second start with a limit of $0.01 stopped after 7 of 36 runs.

## Test 3: one task with the real models

`analyse-log`, one run for each shell and model. All 6 runs were correct. Cost: $0.0282.

| Luna | Correct | Strict | Turns | Commands | Failed commands | Input tokens | Output tokens | Tool output bytes | Time s | Shell time s | Cost $ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bash | 1/1 | 1/1 | 3.00 | 2.00 | 0.00 | 1497 | 140 | 592 | 6.1 | 0.02 | 0.00022 |
| nu | 1/1 | 1/1 | 5.00 | 4.00 | 1.00 | 3027 | 264 | 1384 | 10.6 | 0.16 | 0.00043 |
| nu-tuned | 1/1 | 1/1 | 6.00 | 5.00 | 0.00 | 4892 | 567 | 530 | 13.5 | 0.22 | 0.00071 |

| Sonnet | Correct | Strict | Turns | Commands | Failed commands | Input tokens | Output tokens | Tool output bytes | Time s | Shell time s | Cost $ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bash | 1/1 | 1/1 | 3.00 | 2.00 | 1.00 | 3060 | 331 | 506 | 6.1 | 0.05 | 0.00686 |
| nu | 1/1 | 1/1 | 4.00 | 3.00 | 0.00 | 5366 | 440 | 1651 | 7.2 | 0.13 | 0.01018 |
| nu-tuned | 1/1 | 1/1 | 3.00 | 2.00 | 0.00 | 5083 | 381 | 1471 | 6.0 | 0.09 | 0.00981 |

## Test 4: all tasks with the real models

216 runs in 478 seconds, without an error of the provider. Cost: $0.8359. Each number is the mean of the runs.

- **Strict:** the answer has the exact format of the prompt.
- **Correct:** the files and the value are right. The format of the answer can differ.
- **Failed commands:** the exit code is not 0. This includes a `grep` without a match.
- **Ratio to bash:** the total of the shell divided by the total of `bash`, with a 95% interval from a bootstrap over the tasks. The limits differ slightly in each report, because the bootstrap is random.

### gpt-6-luna

| Shell | Correct | Strict | Turns | Commands | Failed commands | Input tokens | Output tokens | Tool output bytes | Time s | Shell time s | Cost $ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bash | 36/36 | 36/36 | 3.58 | 2.47 | 0.67 | 2415 | 309 | 1148 | 12.4 | 0.03 | 0.00037 |
| nu | 31/36 | 31/36 | 5.92 | 4.56 | 2.28 | 8051 | 661 | 3126 | 13.8 | 0.19 | 0.00079 |
| nu-tuned | 36/36 | 34/36 | 4.06 | 2.89 | 0.31 | 4791 | 375 | 1932 | 8.7 | 0.13 | 0.00051 |

| Ratio to bash | turns | cost | output | wallMs |
| --- | --- | --- | --- | --- |
| nu | 1.65 (1.43 to 1.94) | 2.13 (1.59 to 3.03) | 2.14 (1.63 to 2.90) | 1.12 (0.58 to 2.27) |
| nu-tuned | 1.13 (0.84 to 1.55) | 1.38 (0.93 to 2.19) | 1.21 (0.73 to 2.01) | 0.71 (0.41 to 1.56) |

One request of `bash` in `fix-script` was slow at the provider, and the run took 189 seconds. Without this run, the mean time of `bash` is 7.3 seconds.

| Task | Shell | Correct | Strict | Turns | Commands | Failed commands | Input tokens | Output tokens | Tool output bytes | Time s | Shell time s | Cost $ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| find-largest | bash | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 534 | 100 | 81 | 3.0 | 0.01 | 0.00010 |
| find-largest | nu | 3/3 | 3/3 | 5.33 | 3.67 | 1.33 | 3802 | 407 | 1458 | 12.5 | 0.15 | 0.00052 |
| find-largest | nu-tuned | 3/3 | 3/3 | 7.33 | 6.00 | 0.33 | 10944 | 762 | 1472 | 19.6 | 0.28 | 0.00083 |
| count-lines | bash | 3/3 | 3/3 | 2.33 | 1.00 | 0.00 | 590 | 96 | 12 | 4.0 | 0.01 | 0.00011 |
| count-lines | nu | 2/3 | 2/3 | 4.67 | 3.00 | 2.00 | 2788 | 352 | 1034 | 9.9 | 0.12 | 0.00047 |
| count-lines | nu-tuned | 3/3 | 3/3 | 2.33 | 1.00 | 0.00 | 970 | 79 | 5 | 3.4 | 0.04 | 0.00014 |
| rename-files | bash | 3/3 | 3/3 | 4.00 | 3.00 | 0.67 | 2052 | 423 | 641 | 10.6 | 0.06 | 0.00043 |
| rename-files | nu | 2/3 | 2/3 | 5.33 | 4.33 | 2.00 | 4141 | 416 | 1573 | 13.1 | 0.18 | 0.00060 |
| rename-files | nu-tuned | 3/3 | 2/3 | 5.00 | 3.33 | 0.33 | 4027 | 517 | 1225 | 12.1 | 0.13 | 0.00063 |
| edit-json | bash | 3/3 | 3/3 | 5.00 | 4.00 | 1.33 | 3875 | 742 | 424 | 11.6 | 0.12 | 0.00068 |
| edit-json | nu | 2/3 | 2/3 | 9.00 | 8.00 | 3.33 | 21126 | 1727 | 8280 | 27.1 | 0.32 | 0.00166 |
| edit-json | nu-tuned | 3/3 | 3/3 | 3.67 | 2.33 | 0.33 | 3228 | 293 | 449 | 7.7 | 0.09 | 0.00036 |
| rename-symbol | bash | 3/3 | 3/3 | 6.00 | 5.00 | 1.33 | 4831 | 612 | 5325 | 13.6 | 0.08 | 0.00084 |
| rename-symbol | nu | 1/3 | 1/3 | 7.00 | 5.67 | 3.00 | 6377 | 806 | 1496 | 16.7 | 0.23 | 0.00084 |
| rename-symbol | nu-tuned | 3/3 | 3/3 | 3.33 | 2.33 | 0.33 | 2198 | 353 | 521 | 6.5 | 0.10 | 0.00041 |
| analyse-log | bash | 3/3 | 3/3 | 3.00 | 2.00 | 0.33 | 1328 | 182 | 378 | 4.4 | 0.02 | 0.00022 |
| analyse-log | nu | 3/3 | 3/3 | 5.33 | 3.67 | 0.67 | 4358 | 376 | 2319 | 9.5 | 0.18 | 0.00057 |
| analyse-log | nu-tuned | 3/3 | 3/3 | 3.33 | 2.33 | 0.00 | 2128 | 267 | 420 | 6.2 | 0.18 | 0.00035 |
| sum-csv | bash | 3/3 | 3/3 | 5.67 | 4.00 | 1.67 | 5915 | 443 | 3491 | 11.4 | 0.03 | 0.00072 |
| sum-csv | nu | 3/3 | 3/3 | 7.33 | 5.67 | 3.33 | 6250 | 542 | 1800 | 15.9 | 0.22 | 0.00074 |
| sum-csv | nu-tuned | 3/3 | 2/3 | 3.33 | 2.00 | 0.33 | 8831 | 237 | 8403 | 6.7 | 0.08 | 0.00075 |
| join-data | bash | 3/3 | 3/3 | 4.33 | 3.00 | 1.00 | 5529 | 311 | 2648 | 8.7 | 0.02 | 0.00052 |
| join-data | nu | 3/3 | 3/3 | 6.67 | 5.33 | 1.67 | 31316 | 526 | 12989 | 13.7 | 0.28 | 0.00129 |
| join-data | nu-tuned | 3/3 | 3/3 | 4.67 | 3.67 | 0.00 | 9769 | 315 | 4100 | 9.1 | 0.15 | 0.00063 |
| git-history | bash | 3/3 | 3/3 | 2.33 | 1.33 | 0.33 | 684 | 147 | 56 | 5.1 | 0.02 | 0.00014 |
| git-history | nu | 3/3 | 3/3 | 5.00 | 3.67 | 2.33 | 3185 | 378 | 1115 | 10.5 | 0.16 | 0.00050 |
| git-history | nu-tuned | 3/3 | 3/3 | 3.67 | 2.67 | 1.00 | 2340 | 322 | 507 | 7.2 | 0.12 | 0.00040 |
| write-file | bash | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 629 | 105 | 0 | 4.1 | 0.01 | 0.00012 |
| write-file | nu | 3/3 | 3/3 | 5.00 | 4.00 | 2.33 | 4987 | 957 | 1305 | 13.9 | 0.15 | 0.00082 |
| write-file | nu-tuned | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 990 | 129 | 0 | 3.1 | 0.04 | 0.00016 |
| fix-script | bash | 3/3 | 3/3 | 4.33 | 3.33 | 1.33 | 2480 | 466 | 715 | 68.8 | 0.03 | 0.00049 |
| fix-script | nu | 3/3 | 3/3 | 5.33 | 4.33 | 3.00 | 5457 | 1032 | 3749 | 13.5 | 0.18 | 0.00099 |
| fix-script | nu-tuned | 3/3 | 3/3 | 7.33 | 6.33 | 0.67 | 9644 | 1082 | 1990 | 17.6 | 0.26 | 0.00111 |
| failing-command | bash | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 529 | 82 | 5 | 2.9 | 0.01 | 0.00009 |
| failing-command | nu | 3/3 | 3/3 | 5.00 | 3.33 | 2.33 | 2832 | 407 | 396 | 9.5 | 0.14 | 0.00049 |
| failing-command | nu-tuned | 3/3 | 3/3 | 2.67 | 1.67 | 0.33 | 2428 | 144 | 4091 | 5.6 | 0.08 | 0.00036 |

### claude-sonnet-5-6

| Shell | Correct | Strict | Turns | Commands | Failed commands | Input tokens | Output tokens | Tool output bytes | Time s | Shell time s | Cost $ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| bash | 36/36 | 29/36 | 2.92 | 1.92 | 0.44 | 4656 | 455 | 1520 | 6.0 | 0.04 | 0.00807 |
| nu | 36/36 | 33/36 | 2.97 | 1.97 | 0.17 | 4197 | 369 | 1750 | 6.0 | 0.09 | 0.00692 |
| nu-tuned | 36/36 | 33/36 | 3.03 | 2.06 | 0.19 | 4616 | 380 | 1107 | 6.0 | 0.09 | 0.00656 |

| Ratio to bash | turns | cost | output | wallMs |
| --- | --- | --- | --- | --- |
| nu | 1.02 (0.88 to 1.18) | 0.86 (0.70 to 1.16) | 0.81 (0.65 to 1.10) | 1.00 (0.83 to 1.23) |
| nu-tuned | 1.04 (0.81 to 1.33) | 0.81 (0.53 to 1.34) | 0.83 (0.56 to 1.33) | 1.01 (0.73 to 1.42) |

| Task | Shell | Correct | Strict | Turns | Commands | Failed commands | Input tokens | Output tokens | Tool output bytes | Time s | Shell time s | Cost $ |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| find-largest | bash | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 1527 | 172 | 153 | 3.3 | 0.01 | 0.00249 |
| find-largest | nu | 3/3 | 3/3 | 3.00 | 2.00 | 0.00 | 2976 | 345 | 860 | 5.9 | 0.08 | 0.00546 |
| find-largest | nu-tuned | 3/3 | 3/3 | 3.00 | 2.00 | 0.00 | 3520 | 335 | 354 | 5.7 | 0.08 | 0.00509 |
| count-lines | bash | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 1383 | 132 | 5 | 3.0 | 0.01 | 0.00174 |
| count-lines | nu | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 1410 | 147 | 5 | 3.0 | 0.04 | 0.00202 |
| count-lines | nu-tuned | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 1902 | 143 | 5 | 3.1 | 0.04 | 0.00202 |
| rename-files | bash | 3/3 | 0/3 | 2.67 | 1.67 | 0.00 | 2621 | 420 | 334 | 5.2 | 0.05 | 0.00593 |
| rename-files | nu | 3/3 | 3/3 | 2.67 | 1.67 | 0.00 | 2990 | 322 | 974 | 5.0 | 0.07 | 0.00539 |
| rename-files | nu-tuned | 3/3 | 0/3 | 3.00 | 2.00 | 0.00 | 4184 | 452 | 1159 | 6.3 | 0.08 | 0.00740 |
| edit-json | bash | 3/3 | 1/3 | 5.67 | 4.67 | 1.00 | 21917 | 1420 | 9918 | 14.9 | 0.12 | 0.03146 |
| edit-json | nu | 3/3 | 1/3 | 4.67 | 3.67 | 1.00 | 13863 | 825 | 7673 | 11.1 | 0.15 | 0.02020 |
| edit-json | nu-tuned | 3/3 | 3/3 | 3.00 | 2.00 | 0.00 | 7685 | 447 | 2694 | 6.2 | 0.09 | 0.01028 |
| rename-symbol | bash | 3/3 | 1/3 | 3.67 | 2.67 | 1.00 | 6377 | 644 | 2719 | 8.0 | 0.05 | 0.01158 |
| rename-symbol | nu | 3/3 | 2/3 | 3.00 | 2.00 | 0.67 | 5808 | 463 | 3823 | 6.8 | 0.12 | 0.01033 |
| rename-symbol | nu-tuned | 3/3 | 3/3 | 3.00 | 2.00 | 0.33 | 6400 | 456 | 3325 | 6.6 | 0.10 | 0.01012 |
| analyse-log | bash | 3/3 | 3/3 | 3.00 | 2.00 | 0.33 | 4441 | 372 | 1449 | 5.7 | 0.10 | 0.00752 |
| analyse-log | nu | 3/3 | 3/3 | 3.67 | 2.67 | 0.00 | 5114 | 433 | 1741 | 7.0 | 0.12 | 0.00849 |
| analyse-log | nu-tuned | 3/3 | 3/3 | 4.00 | 3.00 | 0.00 | 6364 | 498 | 1359 | 7.9 | 0.14 | 0.00920 |
| sum-csv | bash | 3/3 | 3/3 | 3.00 | 2.00 | 1.00 | 3415 | 625 | 431 | 6.9 | 0.02 | 0.00882 |
| sum-csv | nu | 3/3 | 3/3 | 2.67 | 1.67 | 0.00 | 2985 | 321 | 1441 | 5.3 | 0.07 | 0.00553 |
| sum-csv | nu-tuned | 3/3 | 3/3 | 2.67 | 1.67 | 0.00 | 3485 | 313 | 889 | 5.2 | 0.07 | 0.00507 |
| join-data | bash | 3/3 | 3/3 | 3.33 | 2.33 | 1.00 | 4880 | 597 | 1462 | 7.2 | 0.03 | 0.01030 |
| join-data | nu | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 1760 | 267 | 623 | 4.2 | 0.04 | 0.00399 |
| join-data | nu-tuned | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 2235 | 252 | 559 | 4.0 | 0.04 | 0.00383 |
| git-history | bash | 3/3 | 3/3 | 2.67 | 1.67 | 0.67 | 2923 | 374 | 1006 | 5.6 | 0.05 | 0.00655 |
| git-history | nu | 3/3 | 3/3 | 3.67 | 2.67 | 0.33 | 4648 | 484 | 1851 | 8.4 | 0.13 | 0.00906 |
| git-history | nu-tuned | 3/3 | 3/3 | 3.33 | 2.33 | 0.00 | 4701 | 471 | 1139 | 7.4 | 0.12 | 0.00772 |
| write-file | bash | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 1755 | 203 | 139 | 3.3 | 0.01 | 0.00261 |
| write-file | nu | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 1765 | 201 | 139 | 3.4 | 0.04 | 0.00259 |
| write-file | nu-tuned | 3/3 | 3/3 | 5.00 | 4.33 | 2.00 | 8458 | 667 | 1102 | 10.5 | 0.17 | 0.01009 |
| fix-script | bash | 3/3 | 3/3 | 3.00 | 2.00 | 0.33 | 3173 | 341 | 611 | 5.5 | 0.02 | 0.00561 |
| fix-script | nu | 3/3 | 3/3 | 4.33 | 3.33 | 0.00 | 5535 | 472 | 1745 | 8.6 | 0.14 | 0.00780 |
| fix-script | nu-tuned | 3/3 | 3/3 | 3.33 | 2.33 | 0.00 | 4502 | 374 | 691 | 6.1 | 0.10 | 0.00591 |
| failing-command | bash | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 1463 | 158 | 10 | 3.1 | 0.01 | 0.00218 |
| failing-command | nu | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 1512 | 151 | 120 | 3.0 | 0.04 | 0.00220 |
| failing-command | nu-tuned | 3/3 | 3/3 | 2.00 | 1.00 | 0.00 | 1960 | 147 | 5 | 3.2 | 0.05 | 0.00199 |

### Runs that failed the strict check

- gpt-6-luna, nu-tuned, rename-files, run 1, only the format is wrong
- gpt-6-luna, nu, rename-symbol, run 1, wrong
- claude-sonnet-5-6, bash, rename-files, run 1, only the format is wrong
- claude-sonnet-5-6, nu-tuned, rename-files, run 1, only the format is wrong
- claude-sonnet-5-6, nu, edit-json, run 1, only the format is wrong
- claude-sonnet-5-6, bash, rename-symbol, run 1, only the format is wrong
- gpt-6-luna, nu, count-lines, run 2, wrong
- gpt-6-luna, nu, rename-files, run 2, wrong
- gpt-6-luna, nu, rename-symbol, run 2, wrong
- gpt-6-luna, nu-tuned, sum-csv, run 2, only the format is wrong
- claude-sonnet-5-6, bash, rename-files, run 2, only the format is wrong
- claude-sonnet-5-6, nu-tuned, rename-files, run 2, only the format is wrong
- claude-sonnet-5-6, bash, rename-symbol, run 2, only the format is wrong
- claude-sonnet-5-6, nu, rename-symbol, run 2, only the format is wrong
- claude-sonnet-5-6, bash, edit-json, run 2, only the format is wrong
- gpt-6-luna, nu, edit-json, run 3, wrong
- claude-sonnet-5-6, bash, rename-files, run 3, only the format is wrong
- claude-sonnet-5-6, nu-tuned, rename-files, run 3, only the format is wrong
- claude-sonnet-5-6, nu, edit-json, run 3, only the format is wrong
- claude-sonnet-5-6, bash, edit-json, run 3, only the format is wrong

The rule for "correct" was added after the run. The strict check refused right work with a sentence as the answer, most often from Sonnet. `report.ts` runs the saved commands again and checks the files.

The 5 wrong runs are all from Luna with `nu`:

- `rename-symbol`, twice: `str replace` without `--all` changed only the first match in each file. The agent reported success.
- `edit-json`: the closure of `update` got the whole record, so the file was copied into its own `dependencies`. The agent reported success.
- `count-lines`: the count was 1 too low for each file.
- `rename-files`: the files were right, but the agent answered 0.

## Result

The hypothesis is wrong for `nu` with Luna. It is not proven for `nu-tuned` with Luna, or for both forms with Sonnet. **Keep `bash`.**

- `nu-tuned` was correct as often as `bash`, 36 of 36 with both models. It cost 38% more with Luna and 19% less with Sonnet, so it does not pass the decision rule. Both intervals include "no difference".
- `nu` without hints is clearly worse with Luna: 31 of 36 correct and 2.1 times the cost. Three runs left wrong files and reported success.
- The hints matter. They reduced the failed commands of Luna from 2.28 to 0.31 for each run.
- With Sonnet, `nu-tuned` was cheaper for structured data: `edit-json` by 67%, `join-data` by 63% and `sum-csv` by 43%. `bash` was cheaper for the other tasks, except `rename-symbol` and `failing-command`. The largest difference was in `write-file`, where `nu-tuned` cost 3.9 times as much. Each of these numbers comes from 3 runs.
- The time of the shell does not matter. Its mean was below 0.2 seconds for each run, and the mean time of a run was 6 to 14 seconds.

## Limits

- The tasks are small. They do not show how the shells behave in a long session on a repository.
- The agent loop is a small copy of the loop of Segno, and the commands ran in bubblewrap and not in a VM.
- Agents tried Python, Perl and Node, which were missing. An image with Python can change the result.
- In `nu-tuned`, `print` still writes a table and not NUON.
- The hint about `r#'...'#` caused failed commands of Sonnet in `write-file`. It stays unchanged in `shells.ts`, so that a new run is comparable.
- In the recorded runs, `/bin/sh` was a broken link in the sandbox. No saved command or output mentions it. The link now works.

## Not tested

- `bash` as the only tool, with `nu` installed in the VM for JSON and CSV
- An image with Python

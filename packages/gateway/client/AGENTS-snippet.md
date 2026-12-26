## Remote builds with fcg

Use `fcg` to run builds, tests, type checks and lint in a remote sandbox. It uploads your working tree, including uncommitted and untracked files that Git does not ignore. Run single-file checks locally when they are fast.

```
fcg run test
fcg run adhoc -- "pnpm vitest run src/foo.test.ts"
fcg wait <id>
fcg logs <id>
fcg cancel <id>
```

Job names come from the gateway configuration. Only some jobs accept your own commands after `--`. Commands run from the repository root.

Give every `fcg run` and `fcg wait` command a 10 minute timeout, because the upload counts toward it. If your shell stops the command, run the same command again without changing any files. It reconnects to the same job. Run `fcg wait` inside the repository. Otherwise the next `fcg run` on the same code shows that result once more instead of starting a new build.

| Exit code | Meaning | What to do |
|---|---|---|
| 0 | Passed | Continue. |
| 1 | The build failed | Read the log and fix the code. |
| 2 | Wrong usage | Fix the command. |
| 3 | Still running | Run the `fcg wait` command it printed. |
| 4 | Gateway or provider fault, or unknown result | Report it. Do not change code because of it. |
| 5 | The build hit its time limit | Report it, or run a smaller job. |
| 6 | Cancelled | Stop. |

`fcg` prints the last 200 log lines. Use `fcg logs <id>` for the whole log. It leaves out files with sensitive names, such as `.env`, and lists them. Do not rename a file to get around this. Never print or look for the gateway token.

import { ArrowUpRight, Check, PlusIcon } from "lucide-react";
import { useState } from "react";
import { SectionHead } from "./section-head";

const providers = [
  {
    name: "Claude Code",
    icon: "/logos/claude-icon.svg",
    cpu: 4, ram: 16, unit: "GB", disk: "30 GB",
    source: "Anthropic",
    href: "https://code.claude.com/docs/en/cloud-environments#resource-limits",
  },
  {
    name: "Codex Pro",
    icon: "/logos/codex-icon-light.svg",
    cpu: 4, ram: 16, unit: "GiB", disk: "32 GiB",
    source: "X report",
    href: "https://x.com/bangbuilds/status/2105225480303747435",
  },
  {
    name: "Antigravity Pro",
    icon: "/logos/antigravity-icon.svg",
    cpu: 2, ram: 8, unit: "GB", disk: "~19 GB",
    source: "Reddit report",
    href: "https://www.reddit.com/r/google_antigravity/comments/1xp4sf5/remote_agent_vm_pro_plan_spec_how_about_ultra_plan/",
  },
  {
    name: "Kiro Pro",
    icon: "/logos/kiro-icon.svg",
    cpu: 8, ram: 30, unit: "GiB", disk: "125 GiB",
    source: "Farcast measurement",
    href: "https://kiro.dev/docs/cloud-sessions/",
  },
];

function totals(agents: typeof providers) {
  const cpu = agents.reduce((sum, provider) => sum + provider.cpu, 0);
  const ram = Math.round(agents.reduce((sum, { ram, unit }) =>
    sum + (unit === "GiB" ? ram * 1024 ** 3 / 1000 ** 3 : ram), 0));
  return { cpu, ram };
}

const { cpu: maxCpu, ram: maxRam } = totals(providers);

export function CloudStats() {
  const [selected, setSelected] = useState(providers.map(({ name }) => name));
  const active = providers.filter(({ name }) => selected.includes(name));
  const { cpu, ram } = totals(active);

  return (
    <section id="compute" aria-labelledby="compute-title"
      className="mx-auto max-w-7xl scroll-mt-16 px-5 pt-6 font-sans sm:px-8 sm:pt-10">
      <SectionHead id="compute-title" title="Why pay for another sandbox?"
        description="Select the agents in your plans to estimate the compute available for one cloud task per agent." />
      <div className="mt-8 grid gap-5 sm:mt-12 lg:grid-cols-2">
        <fieldset className="min-w-0 rounded-2xl bg-card p-3 sm:p-5">
          <legend className="sr-only">Choose cloud agents</legend>
          <div className="mb-3 flex items-center justify-between px-1 sm:px-2">
            <span className="text-xl font-semibold tracking-tight sm:text-2xl">Your agents</span>
            <button type="button" className="min-h-11 cursor-pointer rounded-md text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setSelected(active.length === providers.length ? [] : providers.map(p => p.name))}>
              {active.length === providers.length ? "Clear all" : "Select all"}
            </button>
          </div>
          <div className="grid gap-2">
            {providers.map(({ name, icon, cpu, ram, unit, disk }) => (
              <label key={name} className="group flex cursor-pointer items-center gap-3 rounded-xl bg-background p-3 hover:ring-1 hover:ring-primary/50 has-focus-visible:ring-2 has-focus-visible:ring-ring sm:gap-4 sm:p-5">
                <img alt="" src={icon} className="size-6 shrink-0 sm:size-8 dark:[&[src*='codex']]:invert" />
                <span className="flex-1">
                  <span className="block font-semibold tracking-tight group-hover:text-primary sm:text-lg">{name}</span>
                  <span className="mt-1 flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums sm:gap-x-4 sm:text-sm">
                    <span>{cpu} vCPU</span><span>{ram} {unit} RAM</span><span>{disk} disk</span>
                  </span>
                </span>
                <span className="relative shrink-0">
                  <input type="checkbox" aria-label={name} checked={selected.includes(name)}
                    className="peer absolute inset-0 size-full cursor-pointer opacity-0"
                    onChange={() => setSelected(names => names.includes(name) ? names.filter(n => n !== name) : [...names, name])} />
                  <span className="pointer-events-none grid size-5 place-items-center rounded-[0.375rem] border-[1.5px] border-muted-foreground/60 text-transparent peer-checked:border-primary peer-checked:bg-primary peer-checked:text-primary-foreground motion-safe:transition-colors">
                    <Check aria-hidden size={16} strokeWidth={3} />
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="flex flex-col rounded-2xl bg-card p-3 sm:p-5">
          <h3 className="mb-3 flex min-h-11 items-center px-1 text-xl font-semibold tracking-tight sm:px-2 sm:text-2xl">
            Estimated compute
          </h3>
          <dl aria-live="polite" aria-atomic="true"
            className="grid flex-1 content-evenly gap-5 rounded-xl bg-terminal p-5 font-mono text-terminal-foreground sm:px-7">
            {[
              { label: "Cloud tasks", value: active.length, max: providers.length },
              { label: "vCPUs", value: cpu, max: maxCpu },
              { label: "RAM", value: ram, max: maxRam, unit: " GB" },
            ].map(({ label, value, max, unit }) => (
              <div key={label} className="relative">
                <dt className="absolute top-1 text-sm">{label}</dt>
                <dd className="text-right text-xl font-medium tracking-tight">
                  {value}{unit}
                  <span aria-hidden className="mt-1 block h-2 bg-white/15 [mask-image:linear-gradient(to_right,black_calc(100%-2px),transparent_0)] [mask-size:calc(100%/30)_100%]">
                    <span className="block h-full origin-left bg-blue-400 motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out"
                      style={{ transform: `scaleX(${Math.round(30 * value / max) / 30})` }} />
                  </span>
                </dd>
              </div>
            ))}
          </dl>
          <div className="px-1 pt-4 pb-1 sm:px-2">
            <p className="flex items-center justify-between font-medium">
              Monthly Farcast fee <span className="text-2xl font-semibold tracking-tight text-primary">$0</span>
            </p>
            <p className="mt-1 text-sm text-muted-foreground">Your providers’ fees and usage limits still apply.</p>
          </div>
        </div>
      </div>
      <div className="mt-5 space-y-2.5">
        <details className="group rounded-lg bg-card px-4 sm:px-5">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded-md py-4 font-medium tracking-[-0.015em] hover:text-primary focus-visible:ring-2 focus-visible:ring-ring sm:text-lg">
            How are these estimates calculated?
            <PlusIcon aria-hidden className="size-5 shrink-0 text-muted-foreground group-open:rotate-45 group-open:text-primary motion-safe:transition-transform" />
          </summary>
          <p className="max-w-4xl text-sm leading-relaxed text-muted-foreground">
            Each task runs separately. We add the selected CPU counts and approximate memory across environments, converting GiB to GB before rounding the total. Hardware can vary. Claude’s figures are published limits. Codex and Antigravity figures come from community reports. We measured Kiro’s cloud sandbox ourselves in December 2026: an 8-vCPU Intel Xeon with 30 GiB of RAM, running Amazon Linux in AWS us-east-1.
          </p>
          <div className="flex flex-wrap gap-x-6 pb-4 pt-2">
            {providers.map(({ name, href, source }) => (
              <a key={name} href={href} className="inline-flex min-h-10 items-center gap-1 text-sm text-primary hover:underline">
                {name} · {source} <ArrowUpRight aria-hidden size={15} />
              </a>
            ))}
          </div>
        </details>
        <details className="group rounded-lg bg-card px-4 sm:px-5">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-4 rounded-md py-4 font-medium tracking-[-0.015em] hover:text-primary focus-visible:ring-2 focus-visible:ring-ring sm:text-lg">
            How many tasks can run at once?
            <PlusIcon aria-hidden className="size-5 shrink-0 text-muted-foreground group-open:rotate-45 group-open:text-primary motion-safe:transition-transform" />
          </summary>
          <div className="max-w-4xl space-y-3 pb-5 text-sm leading-relaxed text-muted-foreground">
            <p>With <code>--agent all</code>, Farcast requests one task each from Claude and Codex. Antigravity and Kiro are opt-in. Select agents by name with <code>--agent codex,kiro</code>, for example. Each provider decides how many tasks start immediately.</p>
            <p>Boris Cherny reported <a className="text-primary underline underline-offset-4" href="https://x.com/bcherny/status/2007179836704600237">5–10 Claude web sessions</a>. In 2025, Dominik Kundel reported <a className="text-primary underline underline-offset-4" href="https://x.com/dkundel/status/1930416889093861795">15 parallel Codex tasks</a>. These examples don’t establish plan limits. Kiro documents <a className="text-primary underline underline-offset-4" href="https://kiro.dev/docs/cloud-sessions/">up to 10 concurrent cloud sessions</a> on Pro plans and above. We haven’t verified a count for Antigravity Remote Agents.</p>
          </div>
        </details>
      </div>
      <aside className="mt-6 flex items-start gap-3 px-1 sm:gap-4 sm:px-2">
        <img src="/logos/modal.svg" alt="" className="size-7 shrink-0" />
        <div>
          <h3 className="font-semibold tracking-tight sm:text-lg">Run build checks on Modal</h3>
          <p className="mt-1 max-w-4xl text-sm leading-relaxed text-muted-foreground sm:text-base">
            Modal’s Starter plan includes <a href="https://modal.com/pricing" className="font-medium text-primary underline underline-offset-4">$30 in free compute credits each month</a>.
            Use <code className="text-foreground">farcast exec</code> to run builds, tests and type checks in a disposable Modal sandbox.
            Modal bills for compute beyond the monthly credit.
          </p>
          <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
            Each sandbox reserves 4 vCPUs and 16 GiB of RAM by default and can burst to 16 vCPUs and 32 GiB.
            Modal resources are separate from the agent totals above.
          </p>
        </div>
      </aside>
    </section>
  );
}

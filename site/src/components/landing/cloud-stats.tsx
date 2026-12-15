import { ArrowUpRight, Check, ChevronDown } from "lucide-react";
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
];

export function CloudStats() {
  const [selected, setSelected] = useState(providers.map(({ name }) => name));
  const active = providers.filter(({ name }) => selected.includes(name));
  const cpu = active.reduce((sum, provider) => sum + provider.cpu, 0);
  const ram = Math.round(active.reduce((sum, { ram, unit }) =>
    sum + (unit === "GiB" ? ram * 1024 ** 3 / 1000 ** 3 : ram), 0));

  return (
    <section id="compute" aria-labelledby="compute-title" className="scroll-mt-16 border-y border-neutral-200 bg-neutral-50 font-inter">
      <div className="mx-auto max-w-landing px-5 py-14 sm:px-8 lg:py-20">
        <SectionHead id="compute-title" title="Why pay for another sandbox?"
          description="Choose the agents your plans include. See how much compute you could use with one cloud task per agent." />
        <div className="mt-8 overflow-hidden rounded-2xl border border-neutral-200 bg-white lg:mt-12">
          <div className="grid lg:grid-cols-[3fr_2fr]">
            <fieldset className="min-w-0 px-4 py-5 sm:p-8 lg:p-10">
              <legend className="sr-only">Choose cloud agents</legend>
              <div className="mb-2 flex items-center justify-between text-sm font-medium text-neutral-600">
                <span>Your agents</span>
                <button type="button" className="min-h-10 cursor-pointer text-brand-deep hover:underline"
                  onClick={() => setSelected(active.length === providers.length ? [] : providers.map(p => p.name))}>
                  {active.length === providers.length ? "Clear all" : "Select all"}
                </button>
              </div>
              <div className="divide-y divide-neutral-200 border-t border-neutral-200">
                {providers.map(({ name, icon, cpu, ram, unit, disk }) => (
                  <label key={name} className="group flex cursor-pointer items-center gap-2 py-5 sm:gap-4">
                    <img alt="" src={icon} className="size-6 shrink-0 self-start sm:size-8 sm:self-center dark:[&[src*='codex']]:invert" />
                    <span className="flex-1">
                      <span className="block font-semibold tracking-tight group-hover:text-brand-deep sm:text-xl">{name}</span>
                      <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-neutral-600 tabular-nums sm:gap-x-5 sm:text-sm">
                        <span>{cpu} vCPU</span><span>{ram} {unit} RAM</span><span>{disk} disk</span>
                      </span>
                    </span>
                    <span className="relative shrink-0 self-start sm:self-center">
                      <input type="checkbox" aria-label={name} checked={selected.includes(name)}
                        className="peer absolute inset-0 size-full cursor-pointer opacity-0"
                        onChange={() => setSelected(names => names.includes(name) ? names.filter(n => n !== name) : [...names, name])} />
                      <span className="pointer-events-none grid size-6 place-items-center rounded-md border border-neutral-400 text-transparent peer-checked:border-brand-deep peer-checked:bg-brand-deep peer-checked:text-white peer-focus-visible:outline-2 peer-focus-visible:outline-offset-4 peer-focus-visible:outline-brand-deep motion-safe:transition-colors">
                        <Check aria-hidden size={16} strokeWidth={3} />
                      </span>
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>
            <div className="flex flex-col justify-center bg-brand-soft px-4 py-7 sm:p-8 lg:p-10">
              <p className="text-sm font-medium">Monthly Farcast fee</p>
              <p className="mt-2 text-6xl font-semibold tracking-tighter text-brand-deep lg:text-8xl">$0</p>
              <p className="mt-3 max-w-sm text-sm leading-relaxed text-neutral-600">No extra sandbox subscription. Your providers’ fees and usage limits still apply.</p>
              <dl aria-live="polite" aria-atomic="true" className="mt-6 grid grid-cols-[1fr_1fr_auto] border-t border-brand/20 pt-6">
                {[
                  ["Tasks", active.length],
                  ["Est. vCPUs", cpu],
                  ["Est. RAM", ram + " GB"],
                ].map(([label, value]) => (
                  <div key={label} className="flex flex-col-reverse gap-1">
                    <dt className="text-xs text-neutral-600 sm:text-sm">{label}</dt>
                    <dd className="text-2xl font-semibold tracking-tight tabular-nums sm:text-4xl">{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          </div>
          <div className="divide-y divide-neutral-200 border-t border-neutral-200 px-4 sm:px-8 lg:px-10">
            <details className="group">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-5 font-medium hover:text-brand-deep">
                How are these estimates calculated?
                <ChevronDown aria-hidden className="size-5 shrink-0 group-open:rotate-180 motion-safe:transition-transform" />
              </summary>
              <p className="max-w-3xl text-sm leading-relaxed text-neutral-600">
                Each task runs separately. We add the selected CPU counts and approximate memory across environments, converting GiB to GB before rounding the total. Hardware can vary. Claude’s figures are published limits. Codex and Antigravity figures come from community reports.
              </p>
              <div className="flex flex-wrap gap-x-6 pb-4 pt-2">
                {providers.map(({ name, href, source }) => (
                  <a key={name} href={href} className="inline-flex min-h-10 items-center gap-1 text-sm text-brand-deep hover:underline">
                    {name} · {source} <ArrowUpRight aria-hidden size={15} />
                  </a>
                ))}
              </div>
            </details>
            <details className="group">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 py-5 font-medium hover:text-brand-deep">
                How many tasks can run at once?
                <ChevronDown aria-hidden className="size-5 shrink-0 group-open:rotate-180 motion-safe:transition-transform" />
              </summary>
              <div className="max-w-3xl space-y-3 pb-5 text-sm leading-relaxed text-neutral-600">
                <p>With <code>--agent all</code>, Farcast requests one task from each of the three providers. Each provider decides how many tasks start immediately.</p>
                <p>Boris Cherny reported <a className="text-brand-deep underline underline-offset-4" href="https://x.com/bcherny/status/2007179836704600237">5–10 Claude web sessions</a>. In 2025, Dominik Kundel reported <a className="text-brand-deep underline underline-offset-4" href="https://x.com/dkundel/status/1930416889093861795">15 parallel Codex tasks</a>. These examples don’t establish plan limits. We haven’t verified a count for Antigravity Remote Agents.</p>
              </div>
            </details>
          </div>
        </div>
        <div className="mt-6 flex items-start gap-3 sm:gap-4">
          <img src="/logos/modal.svg" alt="" className="size-7 shrink-0" />
          <div className="max-w-3xl">
            <h3 className="font-semibold tracking-tight">Run build checks on Modal</h3>
            <p className="mt-1 text-sm leading-relaxed text-neutral-600">
              Run <code>farcast exec</code> locally to build, test or type-check a working tree in a disposable Modal sandbox.
              Farcast reserves 4 vCPUs and 16 GiB of RAM by default, with room to burst up to 16 vCPUs and 32 GiB.
              Checks use your own <a href="https://modal.com/pricing" className="text-brand-deep underline underline-offset-4">Modal credits</a> and are separate from the agent totals above.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

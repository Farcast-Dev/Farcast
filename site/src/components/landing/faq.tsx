import { ArrowUpRight, PlusIcon } from "lucide-react";
import { Accordion, AccordionContent, AccordionItem, AccordionPrimitive } from "@/components/ui/accordion";
import type { LandingContent } from "./types";

type Faq = LandingContent["faq"];

export function LandingFaq({ faq }: { faq: Faq }) {
  return (
    <section
      id="faq"
      aria-labelledby="faq-title"
      className="mx-auto grid max-w-7xl scroll-mt-6 items-start lg:scroll-mt-0 gap-9 px-5 pt-16 font-inter sm:px-8 lg:grid-cols-12 lg:gap-12 lg:pt-24"
    >
      <div className="grid items-center gap-4 sm:grid-cols-[1fr_38%] lg:sticky lg:top-24 lg:col-span-5 lg:block">
        <div>
          <h2 id="faq-title" className="max-w-md text-4xl leading-[1.08] font-semibold tracking-[-0.045em] text-balance sm:text-5xl">
            {faq.title}
          </h2>
          <p className="mt-4 max-w-sm text-base leading-relaxed text-pretty text-neutral-600">{faq.description}</p>
          <a href={faq.docs.href} className="group mt-3 inline-flex min-h-11 items-center gap-1.5 rounded-md text-sm font-medium text-brand-deep hover:underline focus-visible:ring-2 focus-visible:ring-brand">
            {faq.docs.label}
            <ArrowUpRight aria-hidden size={16} className="motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5 motion-safe:group-hover:-translate-y-0.5" />
          </a>
        </div>
        <div aria-hidden className="mx-auto aspect-3/2 w-full max-w-xs bg-brand-deep mask-[url('/observatory.webp')] mask-contain mask-center mask-no-repeat mask-luminance sm:max-w-none lg:mx-0 lg:mt-3 xl:-ml-6 xl:w-[calc(100%+3rem)] dark:bg-[#91baff]" />
      </div>

      <div className="space-y-8 lg:col-span-7">
        {faq.categories.map(({ category, items }, group) => (
          <div key={category}>
            <h3 className="mb-3 text-base font-semibold tracking-tight">{category}</h3>
            <Accordion className="space-y-2.5" multiple defaultValue={group === 0 ? [items[0].question] : []}>
              {items.map(({ question, answer }) => (
                <AccordionItem key={question} value={question} className="rounded-xl border-none bg-neutral-50 px-4 ring-1 ring-neutral-200 sm:px-5">
                  <AccordionPrimitive.Header render={<h4 />} className="flex items-center">
                    <AccordionPrimitive.Trigger className="flex flex-1 cursor-pointer items-center justify-between gap-4 rounded-md py-4 text-start text-base font-medium tracking-[-0.015em] outline-none hover:text-brand-deep focus-visible:ring-2 focus-visible:ring-brand aria-expanded:[&>svg]:rotate-45 aria-expanded:[&>svg]:text-brand-deep sm:text-lg">
                      {question}
                      <PlusIcon aria-hidden className="size-5 shrink-0 text-neutral-600 motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out" />
                    </AccordionPrimitive.Trigger>
                  </AccordionPrimitive.Header>
                  <AccordionContent className="max-w-[62ch] pb-5 text-base leading-relaxed text-pretty text-neutral-600">
                    {answer}
                  </AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>
          </div>
        ))}
      </div>
    </section>
  );
}

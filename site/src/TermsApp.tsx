import { TermsPage } from "@/components/terms/terms-page.tsx"
import { farcastContent } from "@/content/landing.ts"
import { terms } from "@/content/terms.ts"
import { MotionProvider } from "@/components/motion-provider.tsx"

// The landing content's in-page links (#how, #faq) point back to the home page from here.
const content: typeof farcastContent = JSON.parse(JSON.stringify(farcastContent).replaceAll('"href":"#', '"href":"/#'))

export default function TermsApp() {
  return (
    <MotionProvider>
      <TermsPage content={content} {...terms} />
    </MotionProvider>
  )
}

import { farcastContent } from "@/content/landing.ts"
import { LandingPage } from "@/components/landing/landing-page.tsx"
import { MotionProvider } from "@/components/motion-provider.tsx"

export default function App() {
  return (
    <MotionProvider>
      <LandingPage content={farcastContent} />
    </MotionProvider>
  )
}

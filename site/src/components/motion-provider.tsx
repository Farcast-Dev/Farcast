import type { ReactNode } from "react";
import { LazyMotion, domAnimation } from "motion/react";

// Loads only the DOM animation features; components use the slim `m` elements.
export function MotionProvider({ children }: { children: ReactNode }) {
  return (
    <LazyMotion features={domAnimation} strict>
      {children}
    </LazyMotion>
  );
}

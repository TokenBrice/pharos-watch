import { Fragment } from "react";
import type { DiagramTone, MechanismDiagramStep } from "./primitives";
import {
  DiagramArrow,
  DiagramReturnArrow,
  DiagramStep,
  MechanismDiagramShell,
} from "./primitives";

export interface MechanismStepText {
  label: string;
  subtitle?: string;
}

export interface ThreeStepReturnArrow {
  fromX: number;
  toX: number;
  topY: number;
  peakY: number;
  label: string;
  tone?: Extract<DiagramTone, "default" | "danger">;
  dashed?: boolean;
  strokeWidth?: number;
}

export interface ThreeStepMechanismDiagramProps {
  ariaLabel: string;
  description: string;
  accentColor: string;
  defaultSteps: readonly [MechanismStepText, MechanismStepText, MechanismStepText];
  stressFootnote?: string;
  returnArrow?: ThreeStepReturnArrow;
  stepTone?: DiagramTone;
  dashed?: boolean;
}

const STEP_SLOTS = [
  { x: 0, width: undefined, arrowX: 150 },
  { x: 200, width: undefined, arrowX: 350 },
  { x: 400, width: 200, arrowX: undefined },
] as const;

function buildSteps(
  defaults: readonly [MechanismStepText, MechanismStepText, MechanismStepText],
  accentColor: string,
  dashed: boolean,
  stepTone: DiagramTone,
): MechanismDiagramStep[] {
  return defaults.map((step, index) => ({
    label: step.label,
    subtitle: step.subtitle,
    accentColor,
    stepNumber: index + 1,
    dashedBorder: dashed ? true : undefined,
    tone: stepTone !== "default" ? stepTone : undefined,
  }));
}

export function ThreeStepMechanismDiagram({
  ariaLabel,
  description,
  accentColor,
  defaultSteps,
  stressFootnote,
  returnArrow,
  stepTone = "default",
  dashed = false,
}: ThreeStepMechanismDiagramProps) {
  const steps = buildSteps(defaultSteps, accentColor, dashed, stepTone);

  return (
    <MechanismDiagramShell
      ariaLabel={ariaLabel}
      description={description}
      desktopHeight={returnArrow ? 155 : undefined}
      steps={steps}
      returnLoop={
        returnArrow
          ? {
              label: returnArrow.label,
              tone: returnArrow.tone,
              dashed: returnArrow.dashed,
            }
          : undefined
      }
      stressFootnote={stressFootnote}
    >
      {steps.map((step, index) => {
        const slot = STEP_SLOTS[index]!;
        return (
          <Fragment key={step.stepNumber}>
            <DiagramStep
              x={slot.x}
              width={slot.width}
              label={step.label}
              subtitle={step.subtitle}
              stepNumber={step.stepNumber}
              accentColor={step.accentColor}
              dashedBorder={step.dashedBorder}
              tone={step.tone}
            />
            {slot.arrowX !== undefined ? <DiagramArrow x={slot.arrowX} dashed={dashed} /> : null}
          </Fragment>
        );
      })}
      {returnArrow ? <DiagramReturnArrow {...returnArrow} /> : null}
    </MechanismDiagramShell>
  );
}

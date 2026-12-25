/** The forecast of the big cards: a pass every ten minutes, which computes only if something changed. */
import type { AppContext } from "../types";
import { bootTimerDelay } from "../lib/boot-timer-delay";
import { createPlanForecaster, type PlanForecaster } from "../services/plan-forecast";

const EVERY_MS = 10 * 60_000;

export function startPlanForecast(ctx: Pick<AppContext, "db" | "broadcastToAll">): PlanForecaster {
  const forecaster = createPlanForecaster(ctx.db, {
    onChange: (forecast) => ctx.broadcastToAll({ type: "plan:forecast", projectId: forecast.projectId, title: forecast.title, forecast }),
  });
  const run = () => { try { forecaster.pass(); } catch (err) { console.warn("[plan-forecast] pass failed", err); } };
  setTimeout(run, bootTimerDelay(90_000)).unref?.();
  setInterval(run, EVERY_MS).unref?.();
  return forecaster;
}

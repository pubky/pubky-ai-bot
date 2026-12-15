export type SwitchName =
  | "consumption"
  | "generation"
  | "replies"
  | "scout"
  | "feed"
  | "web"
  | "proactive"
  | "weekly"
  | "weekly_schedule"
  | "collections";

export const ALL_SWITCHES: SwitchName[] = [
  "consumption",
  "generation",
  "replies",
  "scout",
  "feed",
  "web",
  "proactive",
  "weekly",
  "weekly_schedule",
  "collections",
];

export function envSwitchOn(name: SwitchName | "global"): boolean {
  if (process.env.JEB_DISABLED === "1") return true;
  if (process.env.JEB_SWITCH_GLOBAL === "1") return true;
  const key = `JEB_SWITCH_${name.toUpperCase()}`;
  return process.env[key] === "1";
}

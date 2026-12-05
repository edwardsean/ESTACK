export type GateCommand = { tag: string; c: string; want: "none" | "ask" | "deny"; wantB?: string; label?: string; note?: string; why?: string };
export const COMMANDS: GateCommand[];
export const HOLES: { c: string; want: string; what: string }[];

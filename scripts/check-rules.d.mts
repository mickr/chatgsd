export interface RuleHit {
  line: number;
  text: string;
}

export function directSerialize(path: string, text: string): RuleHit[];
export function literalColors(path: string, text: string): RuleHit[];

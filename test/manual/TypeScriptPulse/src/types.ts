export interface ViewState {
  title: string;
  score: number;
}

export type ScoreFormatter = (n: number) => string;

import { ELO_RULES } from "../shared/protocol.js";

export interface EloEntrant {
  id: number;
  rating: number;
  rounds: number;
  kills: number;
  deaths: number;
}

const SCORE_SIGMOID_SCALE = 110;

export function rateRound(entrants: readonly EloEntrant[]) {
  if (entrants.length < 2) return [];
  const { k, scale, deathPenaltyPercent, minimumRating } = ELO_RULES;
  const factor = k / (entrants.length - 1);
  const scores = entrants.map(({ kills, deaths }) => kills * 100 - deathPenaltyPercent * deaths);
  const changes = entrants.map(() => 0);

  for (let first = 0; first < entrants.length; first++) {
    for (let second = first + 1; second < entrants.length; second++) {
      const expected = 1 / (1 + 10 ** ((entrants[second].rating - entrants[first].rating) / scale));
      const scoreGap = scores[first] - scores[second];
      const actual = scoreGap === 0 ? 0.5 : 1 / (1 + Math.exp(-scoreGap / SCORE_SIGMOID_SCALE));
      const change = factor * (actual - expected);
      changes[first] += change;
      changes[second] -= change;
    }
  }

  return entrants.map(({ id, rating, rounds }, index) =>
    ({ id, rating: Math.max(minimumRating, rating + changes[index]), rounds: rounds + 1 }));
}

import { latestLearningPoint } from "../storage.js";
import { hasQualifiedSignal } from "./data-quality.js";
export { scoreSeries, stableRankSort } from "./scoring-core.js";
export function applyLearningSignal(item) {
  if (!hasQualifiedSignal(item)) return { ...item, rawScore: null, scoreDelta: 0 };
  const previous = latestLearningPoint(item.ticker);
  if (!previous || previous.scoreVersion !== item.scoreVersion || previous.scoreCoverage !== item.scoreCoverage || !Number.isFinite(previous.score)) return { ...item, rawScore:item.score, scoreDelta:0, scoreComparison:{comparable:false,reason:"No previous scan with the same score version and available input weights."} };
  const rawScore = item.score;
  const scoreDelta = rawScore - previous.score;

  return {
    ...item,
    rawScore,
    scoreDelta, scoreComparison:{comparable:true},
    reasons: [
      ...item.reasons,
      scoreDelta >= 5
        ? `Score improved ${scoreDelta} points since the previous local scan.`
        : scoreDelta <= -5
          ? `Score weakened ${Math.abs(scoreDelta)} points since the previous local scan.`
          : "Score change from the previous local scan is small."
    ]
  };
}


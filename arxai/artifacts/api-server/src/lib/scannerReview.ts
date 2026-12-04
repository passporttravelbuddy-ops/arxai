import {
  decorateOpportunitiesWithFinalRead, decorateOpportunitiesWithFvgRead,
  decorateOpportunitiesWithHistory, decorateOpportunitiesWithNewsRisk,
  decorateOpportunitiesWithTimingContext, rankScannerOpportunities, type ScannerOpportunity,
} from "./marketScanner.js";
import { applyViewerSpreadChecks, currentSpreadViewer } from "./scannerSpreadVenue.js";

/**
 * The final market read shared by the Scanner cards and Profit Mission. Runs
 * per request: the spread rule is judged first, on the bound viewer's own MT5
 * quote (the shared snapshot leaves it unchecked), so every later read and
 * the final label see this viewer's verdict.
 */
export async function reviewScannerOpportunities(rows: ScannerOpportunity[]) {
  const spread = applyViewerSpreadChecks(rows, await currentSpreadViewer());
  const history = await decorateOpportunitiesWithHistory(spread);
  const news = await decorateOpportunitiesWithNewsRisk(history);
  const timing = await decorateOpportunitiesWithTimingContext(news);
  const fvg = await decorateOpportunitiesWithFvgRead(timing);
  return decorateOpportunitiesWithFinalRead(rankScannerOpportunities(fvg));
}

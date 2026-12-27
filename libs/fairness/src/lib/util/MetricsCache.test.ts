// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { FairnessModes } from "./FairnessMetrics";
import { MetricsCache } from "./MetricsCache";

describe("MetricsCache", () => {
  const bins = [0, 0, 1, 1];
  const metric = { bins: [0, 0], global: 0 };

  it("requests missing bounds once across performance and fairness", async () => {
    const fetch = jest.fn().mockResolvedValue(metric);
    const cache = new MetricsCache(1, 1, fetch);
    await cache.getMetric(bins, 0, 0, "recall_score", false);
    const fairness = await cache.getFairnessMetric(
      bins,
      0,
      0,
      "recall_score_min",
      FairnessModes.Min,
      true
    );
    expect(fairness).toEqual({ overall: 0 });
    const result = await cache.getMetric(bins, 0, 0, "recall_score", true);
    expect(result).toEqual({ bins: [0, 0], global: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][0].errorBarsEnabled).toBe(true);
  });

  it("forgets unavailable bounds only for cleared rows", async () => {
    const fetch = jest.fn().mockResolvedValue(metric);
    const cache = new MetricsCache(2, 1, fetch);
    await cache.getMetric(bins, 0, 0, "recall_score", true);
    await cache.getMetric(bins, 1, 0, "recall_score", true);
    cache.clearCache(0);
    await cache.getMetric(bins, 0, 0, "recall_score", false);
    await cache.getMetric(bins, 0, 0, "recall_score", true);
    await cache.getMetric(bins, 1, 0, "recall_score", true);
    expect(fetch).toHaveBeenCalledTimes(4);
    cache.clearCache();
    await cache.getMetric(bins, 1, 0, "recall_score", false);
    await cache.getMetric(bins, 1, 0, "recall_score", true);
    expect(fetch).toHaveBeenCalledTimes(6);
  });
});

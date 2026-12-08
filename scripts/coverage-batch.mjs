export async function publishCoverageBatch(call, plan, entries) {
  try {
    return await call('/api/market/refresh-results', {revision:plan.revision,offset:plan.offset,entries});
  } catch (error) {
    if (error.status !== 409 || error.code !== 'COVERAGE_CHANGED') throw error;
    return null;
  }
}

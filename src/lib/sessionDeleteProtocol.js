export function isSessionDeleteReceipt(result, expectedRevision) {
  return Number.isSafeInteger(expectedRevision) && expectedRevision >= 0
    && result?.ok === true && result.deleted === true && result.previousRevision === expectedRevision
}

export function sessionDeleteError(code) {
  return Object.assign(new Error(code), { code, name: 'SessionRequestError' })
}

export function sessionDeleteOwnerScope(state) {
  return JSON.stringify([state?.sessionCatalogSource?.backendInstanceId || '', state?.user?.id || '', state?.isLoggedIn ?? null])
}

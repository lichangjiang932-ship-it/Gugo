export function respondToModelCatalog(req, res, modelName) {
  if (req.method !== 'GET' || req.url !== '/v1/models') return false
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({
    object: 'list',
    data: [{ id: modelName, object: 'model', created: 0, owned_by: 'cli-fixture' }],
  }))
  return true
}

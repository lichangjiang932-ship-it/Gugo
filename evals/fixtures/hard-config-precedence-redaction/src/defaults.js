export function createDefaultConfig() {
  return {
    app: {
      name: 'service',
      port: 3000,
      debug: true,
    },
    db: {
      host: 'localhost',
      port: 5432,
      poolSize: 10,
      password: '',
    },
    auth: {
      apiKey: '',
      tokens: [],
    },
    features: ['metrics', 'health'],
  }
}

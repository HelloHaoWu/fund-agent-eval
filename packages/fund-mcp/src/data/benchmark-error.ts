export class BenchmarkError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BenchmarkError'
  }
}

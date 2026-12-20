// Fixture for the coverage helper: one function a test calls, one it never does.
export function double(n) {
  return n * 2;
}

export function neverCalled() {
  return 'no test reaches this line';
}

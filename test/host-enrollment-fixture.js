import { openHostEnrollment } from '../src/host-enrollment.js';

export function issueEnrollment(dataDir, now) {
  const store = openHostEnrollment(dataDir);
  try {
    return store.issue(now);
  } finally {
    store.close();
  }
}

interface Page<T> {
  rows: T[];
  total: number;
}

export function createPagedReader<T>(setLoading: (loading: boolean) => void, onError: (failure: unknown) => void) {
  let revision = 0;
  let disposed = false;

  return {
    async load(
      target: number,
      size: number,
      fetchPage: (page: number) => Promise<Page<T>>,
      apply: (result: Page<T>, page: number) => void,
    ) {
      if (disposed) return;
      const ticket = ++revision;
      const isCurrent = () => !disposed && ticket === revision;
      setLoading(true);
      try {
        let result = await fetchPage(target);
        if (!isCurrent()) return;
        const last = Math.max(1, Math.ceil(result.total / size));
        if (target > last) {
          target = last;
          result = await fetchPage(target);
          if (!isCurrent()) return;
        }
        apply(result, target);
      } catch (failure) {
        if (isCurrent()) onError(failure);
      } finally {
        if (isCurrent()) setLoading(false);
      }
    },
    dispose() { disposed = true; },
  };
}

import { render, screen } from '@testing-library/react';
import HomePage from '../app/page';

it('links to the event and shows its price and remaining seats', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (new URL(String(url)).pathname !== '/events') throw new Error('Unexpected request');
    return {
      json: async () => [{ id: 7, name: 'Festival', base_price_cents: 5000, available: 3 }],
    } as Response;
  };
  try {
    render(<HomePage />);
    expect((await screen.findByRole('link', { name: 'Festival' })).getAttribute('href')).toBe('/events/7');
    expect(screen.getByText(/3 seats left/).textContent).toContain('$50.00');
  } finally {
    global.fetch = originalFetch;
  }
});

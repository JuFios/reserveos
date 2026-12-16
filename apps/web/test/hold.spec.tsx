import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api } from '../app/api';
import EventPage from '../app/events/[id]/page';

const mockPush = jest.fn();
jest.mock('next/navigation', () => ({ useParams: () => ({ id: '7' }), useRouter: () => ({ push: mockPush }) }));
jest.mock('../app/api', () => ({ api: jest.fn(), API: 'http://localhost' }));

it('keeps the selection on refusal and navigates only for a valid order', async () => {
  const original = global.EventSource;
  global.EventSource = jest.fn(() => ({ addEventListener: jest.fn() })) as unknown as typeof EventSource;
  try {
    const send = jest.mocked(api);
    send.mockResolvedValueOnce([{ id: '42', label: 'A1', status: 'available' }])
      .mockResolvedValueOnce({ message: 'seat not available' }).mockResolvedValueOnce({ orderId: 17 });
    render(<EventPage />);
    fireEvent.click(await screen.findByText('A1'));
    fireEvent.change(screen.getByPlaceholderText('Email'), { target: { value: 'a@x.io' } });
    await act(async () => { fireEvent.click(screen.getByText('Hold 1 seat(s)')); });
    expect(mockPush).not.toHaveBeenCalled();
    expect((await screen.findByRole('alert')).textContent).toBe('seat not available');
    fireEvent.click(screen.getByText('Hold 1 seat(s)'));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/orders/17'));
    expect(JSON.parse(String(send.mock.calls[2][1]?.body))).toEqual({ email: 'a@x.io', seatIds: ['42'] });
  } finally {
    global.EventSource = original;
  }
});

it('lets the buyer remove a selection taken by another customer and retry', async () => {
  const original = global.EventSource;
  const stream = new EventTarget();
  global.EventSource = jest.fn(() => stream) as unknown as typeof EventSource;
  try {
    const seats = [
      { id: '42', label: 'A1', status: 'available' },
      { id: '43', label: 'A2', status: 'available' },
    ];
    const send = jest.mocked(api).mockClear();
    send.mockResolvedValueOnce(seats).mockResolvedValueOnce({ message: 'seat not available' })
      .mockResolvedValueOnce([{ ...seats[0], status: 'held' }, seats[1]]).mockResolvedValueOnce({ orderId: 18 });
    render(<EventPage />);
    fireEvent.click(await screen.findByText('A1'));
    fireEvent.change(screen.getByPlaceholderText('Email'), { target: { value: 'a@x.io' } });
    fireEvent.click(screen.getByText('Hold 1 seat(s)'));
    await screen.findByRole('alert');
    await act(async () => { stream.dispatchEvent(new Event('change')); });
    fireEvent.click(screen.getByText('A1'));
    expect((screen.getByText('A1') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('A2'));
    fireEvent.click(screen.getByText(/^Hold /));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith('/orders/18'));
    expect(JSON.parse(String(send.mock.calls[3][1]?.body)).seatIds).toEqual(['43']);
  } finally {
    global.EventSource = original;
  }
});

ALTER TABLE events ADD CONSTRAINT events_base_price_range
  CHECK (base_price_cents BETWEEN 1 AND 10000000);

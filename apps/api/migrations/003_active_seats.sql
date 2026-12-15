-- Match ECMAScript trim and use ICU root casing even in a C-locale database.
CREATE FUNCTION canonical_order_email(raw text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT lower(btrim(raw,
    U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'
  ) COLLATE pg_catalog."und-x-icu")
$$;

UPDATE orders SET email = canonical_order_email(email);
ALTER TABLE orders ADD CONSTRAINT orders_email_canonical CHECK (
  email = canonical_order_email(email) AND char_length(email) <= 254
  AND email COLLATE "C" ~ '^[^@]+@[^@]+$'
  AND email COLLATE "C" !~ U&'[\0001-\0020\007F-\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'
);

-- A starter payment could overwrite a paid total. Only outstanding holds must
-- still be payable from a complete set of quoted items.
DO $$
BEGIN
  IF EXISTS (
    SELECT o.id FROM orders o LEFT JOIN order_items i ON i.order_id = o.id
    WHERE o.status = 'held' GROUP BY o.id
    HAVING count(i.seat_id) = 0 OR min(i.price_cents) <= 0
      OR o.total_cents <> sum(i.price_cents) + (sum(i.price_cents) * 35 + 500) / 1000
  ) THEN
    RAISE EXCEPTION 'Incomplete held quote'
      USING ERRCODE = '23514', CONSTRAINT = 'orders_held_quote_complete';
  END IF;
END $$;

ALTER TABLE orders
  ADD COLUMN active boolean GENERATED ALWAYS AS (status NOT IN ('expired', 'failed', 'cancelled')) STORED,
  ADD UNIQUE (id, event_id, email, active);
ALTER TABLE seats ADD UNIQUE (id, event_id);

ALTER TABLE order_items ADD COLUMN event_id integer, ADD COLUMN email text, ADD COLUMN active boolean;
UPDATE order_items i SET event_id = o.event_id, email = o.email, active = o.active
FROM orders o WHERE o.id = i.order_id;

ALTER TABLE order_items
  ALTER COLUMN event_id SET NOT NULL, ALTER COLUMN email SET NOT NULL, ALTER COLUMN active SET NOT NULL,
  DROP CONSTRAINT order_items_order_id_fkey,
  DROP CONSTRAINT order_items_seat_id_fkey,
  ADD CONSTRAINT order_items_order_fk FOREIGN KEY (order_id, event_id, email, active)
    REFERENCES orders(id, event_id, email, active) ON UPDATE CASCADE,
  ADD CONSTRAINT order_items_seat_event_fk FOREIGN KEY (seat_id, event_id)
    REFERENCES seats(id, event_id);

CREATE UNIQUE INDEX order_items_active_seat ON order_items(seat_id) WHERE active;

-- Only rebuild the map after proving that each seat has at most one owner.
UPDATE seats s
SET order_id = i.order_id,
    status = CASE WHEN i.order_id IS NULL THEN 'available'
                  WHEN o.status = 'paid' THEN 'sold' ELSE 'held' END
FROM seats original
LEFT JOIN order_items i ON i.seat_id = original.id AND i.active
LEFT JOIN orders o ON o.id = i.order_id
WHERE s.id = original.id;

ALTER TABLE order_items ADD COLUMN customer_slot integer;

-- Active orders share the customer's eight slots. Historical orders can each reuse them.
WITH numbered AS (
  SELECT order_id, seat_id, row_number() OVER (
    PARTITION BY event_id, email, CASE WHEN active THEN NULL ELSE order_id END
    ORDER BY order_id, seat_id
  ) AS slot
  FROM order_items
)
UPDATE order_items i SET customer_slot = n.slot
FROM numbered n WHERE i.order_id = n.order_id AND i.seat_id = n.seat_id;

ALTER TABLE order_items
  ALTER COLUMN customer_slot SET NOT NULL,
  ADD CONSTRAINT order_items_slot_range CHECK (customer_slot BETWEEN 1 AND 8);

CREATE UNIQUE INDEX order_items_active_customer_slot
  ON order_items(event_id, email, customer_slot) WHERE active;

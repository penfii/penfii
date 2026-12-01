-- Every schema and data change after v0.5.1, as one file.

-- ===== where a Ticket made from chat came from =====

-- A Ticket created from a chat message remembers that message (a reply keeps its own id; its thread
-- root is kept for opening it). At most one origin per Ticket, written in the Ticket's own create
-- transaction. The origin is shown only to someone who can read both the Ticket and the message, and
-- it neither grants nor narrows access to either. Tickets made before this file have no origin; none
-- is guessed for them.

CREATE TABLE penfii.ticket_origins (
    ticket_id uuid NOT NULL,
    message_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    thread_root_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT ticket_origins_pkey PRIMARY KEY (ticket_id),
    CONSTRAINT ticket_origins_ticket_id_fkey FOREIGN KEY (ticket_id) REFERENCES penfii.tickets(id),
    CONSTRAINT ticket_origins_message_id_fkey FOREIGN KEY (message_id) REFERENCES penfii.messages(id),
    CONSTRAINT ticket_origins_conversation_id_fkey FOREIGN KEY (conversation_id) REFERENCES penfii.conversations(id)
);

CREATE INDEX ticket_origins_message_id_idx ON penfii.ticket_origins (message_id);


## mcp-agent-mail CLI Commands (from cli.py)

### Available Commands
- `list_projects` - List all projects
- `list_acks` - List ack-required messages (missing ack) for an agent
- `acks_pending` - List pending acks with age, read status, thread info
- `acks_remind` - Send reminder for pending acks
- `acks_overdue` - List overdue acks
- `config_set_port` - Set HTTP port in .env

### Key Functions
- `list_acks(project_key, agent_name, limit)` - Lists messages where ack_required=True and ack_ts is None
- `acks_pending(project, agent, limit)` - Same but with more detail (read_ts, age, thread)
- `acks_remind` - Sends reminders for pending acks
- `acks_overdue` - Lists overdue acks

### How it works
- Uses SQLAlchemy with async sessions
- Queries Message + MessageRecipient tables
- Filters by project_id, agent_id, ack_required=True, ack_ts IS NULL
- Results ordered by created_ts DESC

### MCP Tools Available
The MCP server exposes these tools:
- `list_projects` - list all projects
- `list_acks` - list ack-required messages for an agent
- `acks_pending` - list pending acks with details
- `acks_remind` - send reminders
- `acks_overdue` - list overdue acks

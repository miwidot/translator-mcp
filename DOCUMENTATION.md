# Translation MCP Server - Complete Documentation

## Table of Contents
1. [Overview](#overview)
2. [Architecture](#architecture)
3. [Security Model](#security-model)
4. [Database Setup](#database-setup)
5. [Server Implementation](#server-implementation)
6. [AI Integration](#ai-integration)
7. [Workflow Examples](#workflow-examples)
8. [Deployment Guide](#deployment-guide)
9. [Monitoring & Maintenance](#monitoring--maintenance)
10. [Troubleshooting](#troubleshooting)

## Overview

The Translation MCP Server is a secure bridge between AI and your live database, enabling automated translation of content from English to German. It uses the Model Context Protocol (MCP) to expose controlled database operations as tools that AI can use.

### Key Principles
- **Least Privilege**: Only the minimum required permissions
- **Audit Everything**: Complete logging of all operations
- **Fail Safe**: Transactions ensure data integrity
- **Zero Trust**: Validate everything, trust nothing

## Architecture

```
┌─────────────────┐         ┌──────────────────┐         ┌──────────────┐
│       AI        │ <-----> │   MCP Server     │ <-----> │   Database   │
│                 │   MCP   │                  │  MySQL  │              │
│  - Translates   │         │  - Validates     │         │  - Stores    │
│  - Orchestrates │         │  - Authorizes    │         │  - Audits    │
└─────────────────┘         └──────────────────┘         └──────────────┘
                                     │
                                     ▼
                            ┌──────────────────┐
                            │   Audit Logs     │
                            │                  │
                            │  - Who/What/When │
                            │  - Session Track │
                            └──────────────────┘
```

### Component Responsibilities

1. **AI**: 
   - Fetches content needing translation
   - Performs English to German translation
   - Sends translated content back through MCP

2. **MCP Server**:
   - Validates all requests against whitelist
   - Enforces column-level permissions
   - Manages database connections securely
   - Logs all operations for audit

3. **Database**:
   - Stores multi-language content
   - Maintains audit trail
   - Enforces user permissions at DB level

## Security Model

### 1. Database User Permissions

The MCP server uses a restricted database user with only:
- `SELECT` on all tables (to read English content)
- `UPDATE` on specific German columns only
- `INSERT` on audit table only
- **NO** `DELETE`, `CREATE`, `DROP`, or `ALTER` permissions

```sql
-- Example permission grant
GRANT SELECT ON database.* TO 'mcp_translator'@'%';
GRANT UPDATE (german_title, german_description) ON database.products TO 'mcp_translator'@'%';
GRANT INSERT ON database.translation_audit TO 'mcp_translator'@'%';
```

### 2. Column Whitelisting

The server maintains a whitelist of translatable columns per table:

```javascript
{
  "products": {
    "translatableColumns": ["german_title", "german_description", "german_content"]
  },
  "categories": {
    "translatableColumns": ["german_name", "german_description"]
  }
}
```

Any attempt to update non-whitelisted columns is rejected before reaching the database.

### 3. Input Validation

All inputs are validated using Zod schemas:
- Table names must be in the whitelist
- Column names must be in the table's translatable columns
- IDs must be positive integers
- Limits are capped (max 100 items per request)

### 4. Audit Logging

Every translation operation creates an audit record:
```sql
CREATE TABLE translation_audit (
    id INT AUTO_INCREMENT PRIMARY KEY,
    table_name VARCHAR(100),        -- Which table
    record_id INT,                   -- Which record
    column_name VARCHAR(100),        -- Which column
    old_value TEXT,                  -- Previous value
    new_value TEXT,                  -- New translation
    session_id VARCHAR(255),         -- Unique session identifier
    translated_by VARCHAR(100),      -- Who (always 'ai')
    translated_at TIMESTAMP          -- When
);
```

### 5. Connection Security

- **SSL/TLS**: Encrypted connections to remote databases
- **Connection Pooling**: Limited concurrent connections (default: 5)
- **Timeout Protection**: Connections timeout after inactivity
- **Rate Limiting**: Built-in protection against rapid requests

## Database Setup

### Step 1: Create Restricted User

```sql
-- Create user with strong password
CREATE USER 'mcp_translator'@'%' IDENTIFIED BY 'V3ry$tr0ng!P@ssw0rd';

-- Grant minimal permissions
GRANT SELECT ON your_database.* TO 'mcp_translator'@'%';

-- Grant UPDATE only on German columns for each table
GRANT UPDATE (german_title, german_description, updated_at) 
ON your_database.products TO 'mcp_translator'@'%';

GRANT UPDATE (german_name, german_description, updated_at) 
ON your_database.categories TO 'mcp_translator'@'%';

-- Create and grant access to audit table
CREATE TABLE translation_audit (...);
GRANT INSERT ON your_database.translation_audit TO 'mcp_translator'@'%';

FLUSH PRIVILEGES;
```

### Step 2: Verify Permissions

```sql
-- Check granted permissions
SHOW GRANTS FOR 'mcp_translator'@'%';

-- Test that DELETE is blocked
-- This should fail:
DELETE FROM products WHERE id = 1;  -- ERROR: DELETE command denied
```

### Step 3: Prepare Tables

Your tables should have parallel English and German columns:

```sql
CREATE TABLE products (
    id INT PRIMARY KEY AUTO_INCREMENT,
    english_title VARCHAR(255),
    german_title VARCHAR(255),
    english_description TEXT,
    german_description TEXT,
    price DECIMAL(10,2),          -- Protected from modification
    stock INT,                     -- Protected from modification
    created_at TIMESTAMP,
    updated_at TIMESTAMP
);
```

## Server Implementation

### Core Components

#### 1. Connection Pool
```typescript
const pool = mysql.createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    ssl: { rejectUnauthorized: true },
    connectionLimit: 5,              // Max 5 concurrent connections
    waitForConnections: true,
    queueLimit: 0
});
```

#### 2. Request Validation
```typescript
private validateTableAccess(table: string): void {
    if (!config.allowedTables[table]) {
        throw new Error(`Access denied for table: ${table}`);
    }
}

private getTranslatableColumns(table: string): string[] {
    return config.allowedTables[table]?.translatableColumns || [];
}
```

#### 3. Tool Handlers

The server exposes 4 tools to AI:

**get_translation_items**
- Fetches records needing translation
- Returns JSON with English and German content
- Supports pagination and filtering

**update_translation**
- Updates a single record's German translations
- Creates audit log entry
- Uses transaction for consistency

**bulk_update_translations**
- Updates multiple records in one transaction
- All-or-nothing approach
- Efficient for batch processing

**get_translation_progress**
- Returns statistics on translation completion
- Shows per-column progress
- Tracks session activity

## AI Integration

### Setup in MCP Client

1. **Install MCP Server**:
```bash
cd /path/to/translatemcp
npm install
npm run build
```

2. **Configure MCP Client** (e.g., Claude Desktop: `~/Library/Application Support/Claude/claude_desktop_config.json`):
```json
{
  "mcpServers": {
    "translation-server": {
      "command": "node",
      "args": ["/absolute/path/to/translatemcp/dist/index.js"],
      "env": {
        "DB_HOST": "your-server.com",
        "DB_PORT": "3306",
        "DB_USER": "mcp_translator",
        "DB_PASSWORD": "secure_password",
        "DB_NAME": "your_database",
        "DB_SSL": "true",
        "ALLOWED_TABLES": "{\"products\":{\"translatableColumns\":[\"german_title\",\"german_description\"]}}"
      }
    }
  }
}
```

3. **Restart MCP Client** to load the MCP server

### How AI Uses the Tools

When you ask AI to translate your database content:

1. **Discovery Phase**:
   - AI calls `get_translation_progress` to understand what needs translation
   - Identifies tables with untranslated content

2. **Fetch Phase**:
   - AI calls `get_translation_items` to get batches of content
   - Receives JSON with English content and empty/partial German fields

3. **Translation Phase**:
   - AI translates each piece of content
   - Maintains context and consistency across translations

4. **Update Phase**:
   - AI calls `bulk_update_translations` to save translations
   - All updates happen in a single transaction

5. **Verification Phase**:
   - AI can call `get_translation_progress` again to verify completion

## Workflow Examples

### Example 1: Simple Product Translation

**You**: "Translate the first 5 products to German"

**AI's Process**:
```javascript
// 1. Fetch products
{
  "tool": "get_translation_items",
  "args": {
    "table": "products",
    "limit": 5,
    "untranslatedOnly": true
  }
}

// 2. Receives:
{
  "items": [
    {
      "id": 1,
      "english_title": "Wireless Mouse",
      "english_description": "High precision optical mouse",
      "german_title": null,
      "german_description": null
    },
    // ... more items
  ]
}

// 3. Translates and updates:
{
  "tool": "bulk_update_translations",
  "args": {
    "table": "products",
    "updates": [
      {
        "id": 1,
        "translations": {
          "german_title": "Kabellose Maus",
          "german_description": "Hochpräzise optische Maus"
        }
      },
      // ... more updates
    ]
  }
}
```

### Example 2: Selective Translation

**You**: "Only translate product titles, leave descriptions for later"

**AI's Process**:
```javascript
// Fetches all items but only updates title columns
{
  "tool": "update_translation",
  "args": {
    "table": "products",
    "id": 1,
    "translations": {
      "german_title": "Kabellose Maus"
      // Deliberately omits german_description
    }
  }
}
```

### Example 3: Progress Monitoring

**You**: "How many products have been translated?"

**AI's Process**:
```javascript
{
  "tool": "get_translation_progress",
  "args": {
    "table": "products"
  }
}

// Receives detailed statistics:
{
  "table": "products",
  "columns": {
    "german_title": {
      "total": 1000,
      "translated": 750,
      "untranslated": 250
    },
    "german_description": {
      "total": 1000,
      "translated": 600,
      "untranslated": 400
    }
  },
  "sessionStats": {
    "translatedRecords": 150,
    "totalTranslations": 300,
    "lastTranslation": "2024-01-15T10:30:00Z"
  }
}
```

## Deployment Guide

### Local Development

1. **Setup Environment**:
```bash
cp .env.example .env
# Edit .env with your database credentials
```

2. **Test Connection**:
```bash
npm run dev
# Check logs for successful connection
```

3. **Test with AI**:
- Configure MCP client
- Ask AI to fetch a single item first
- Verify audit logs are created

### Production Deployment

#### Option 1: Systemd Service (Linux)

Create `/etc/systemd/system/translation-mcp.service`:
```ini
[Unit]
Description=Translation MCP Server
After=network.target

[Service]
Type=simple
User=mcp-service
WorkingDirectory=/opt/translation-mcp
ExecStart=/usr/bin/node /opt/translation-mcp/dist/index.js
Restart=always
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

Start service:
```bash
sudo systemctl enable translation-mcp
sudo systemctl start translation-mcp
sudo systemctl status translation-mcp
```

#### Option 2: Docker Container

Create `Dockerfile`:
```dockerfile
FROM node:18-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --only=production
COPY dist ./dist
USER node
CMD ["node", "dist/index.js"]
```

Build and run:
```bash
docker build -t translation-mcp .
docker run -d \
  --name translation-mcp \
  --env-file .env \
  --restart unless-stopped \
  translation-mcp
```

#### Option 3: PM2 Process Manager

```bash
npm install -g pm2
pm2 start dist/index.js --name translation-mcp
pm2 save
pm2 startup
```

### Security Hardening

1. **Network Security**:
   - Use SSH tunnel or VPN for database connection
   - Restrict database user to specific IP ranges
   - Enable firewall rules

2. **Database Security**:
   ```sql
   -- Restrict to specific IP
   CREATE USER 'mcp_translator'@'192.168.1.100' ...
   
   -- Require SSL
   ALTER USER 'mcp_translator'@'%' REQUIRE SSL;
   ```

3. **Application Security**:
   - Run as non-root user
   - Use environment variables for secrets
   - Enable rate limiting
   - Implement request timeouts

4. **Monitoring**:
   - Set up alerts for failed authentication
   - Monitor audit log growth
   - Track translation rates

## Monitoring & Maintenance

### Daily Checks

1. **Check Translation Activity**:
```sql
-- Today's translations
SELECT 
    table_name,
    COUNT(*) as translations,
    COUNT(DISTINCT record_id) as records
FROM translation_audit
WHERE DATE(translated_at) = CURDATE()
GROUP BY table_name;
```

2. **Check for Errors**:
```bash
# Check server logs
tail -f translation-audit.log | grep ERROR
```

3. **Monitor Connection Pool**:
```sql
-- Check active connections
SHOW PROCESSLIST;
```

### Weekly Maintenance

1. **Backup Audit Logs**:
```sql
-- Export audit logs
SELECT * FROM translation_audit
WHERE translated_at < DATE_SUB(NOW(), INTERVAL 7 DAY)
INTO OUTFILE '/backup/audit_backup.csv';
```

2. **Review Permissions**:
```sql
-- Verify user permissions haven't changed
SHOW GRANTS FOR 'mcp_translator'@'%';
```

3. **Check Translation Quality**:
```sql
-- Sample recent translations for review
SELECT 
    t.english_title,
    t.german_title,
    a.translated_at
FROM products t
JOIN translation_audit a ON t.id = a.record_id
WHERE a.table_name = 'products'
ORDER BY a.translated_at DESC
LIMIT 10;
```

### Performance Optimization

1. **Index Optimization**:
```sql
-- Add indexes for common queries
ALTER TABLE products ADD INDEX idx_german_null (german_title, german_description);
ALTER TABLE translation_audit ADD INDEX idx_session_date (session_id, translated_at);
```

2. **Connection Pool Tuning**:
```javascript
// Adjust based on load
connectionLimit: 10,  // Increase if needed
acquireTimeout: 60000,  // Timeout for acquiring connection
```

3. **Batch Size Optimization**:
- Start with 10-20 items per batch
- Increase gradually based on performance
- Monitor database load

## Troubleshooting

### Common Issues

#### 1. Connection Refused
**Error**: `Error: connect ECONNREFUSED`

**Solutions**:
- Check database is running
- Verify host and port in .env
- Check firewall rules
- Test connection with mysql client

#### 2. Access Denied
**Error**: `Error: Access denied for user 'mcp_translator'`

**Solutions**:
- Verify username and password
- Check user exists: `SELECT User FROM mysql.user WHERE User='mcp_translator';`
- Verify permissions: `SHOW GRANTS FOR 'mcp_translator'@'%';`
- Check host restrictions

#### 3. Column Not Allowed
**Error**: `Column X is not allowed for translation`

**Solutions**:
- Check ALLOWED_TABLES configuration
- Verify column exists in table
- Ensure column is in translatableColumns array

#### 4. SSL Connection Error
**Error**: `Error: SSL connection error`

**Solutions**:
- Verify SSL is enabled on database
- Check certificate validity
- Try connecting without SSL first (development only)
- Update SSL configuration in connection

#### 5. Transaction Rollback
**Error**: `Transaction rolled back`

**Solutions**:
- Check for constraint violations
- Verify data types match
- Look for trigger conflicts
- Review audit logs for details

### Debug Mode

Enable detailed logging:

```javascript
// In src/index.ts
const logger = winston.createLogger({
  level: process.env.DEBUG ? 'debug' : 'info',
  // ...
});

// Add debug logs
logger.debug('Query executed', { query, params });
```

Run with debug:
```bash
DEBUG=true npm run dev
```

### Testing Tools

1. **Test Database Connection**:
```bash
mysql -h your-server.com -u mcp_translator -p your_database
```

2. **Test Permissions**:
```sql
-- Should work
SELECT * FROM products LIMIT 1;
UPDATE products SET german_title = 'Test' WHERE id = 1;

-- Should fail
DELETE FROM products WHERE id = 1;
DROP TABLE products;
```

3. **Test MCP Server**:
```bash
# Manual test without AI
echo '{"jsonrpc":"2.0","method":"tools/list","id":1}' | node dist/index.js
```

### Recovery Procedures

#### Rollback Translation
```sql
-- Revert specific translation using audit log
UPDATE products p
JOIN translation_audit a ON p.id = a.record_id
SET p.german_title = a.old_value
WHERE a.id = 12345;  -- Specific audit record
```

#### Bulk Rollback
```sql
-- Revert all translations from a session
UPDATE products p
JOIN (
    SELECT record_id, column_name, old_value
    FROM translation_audit
    WHERE session_id = 'session_xyz'
    AND table_name = 'products'
) a ON p.id = a.record_id
SET 
    p.german_title = CASE 
        WHEN a.column_name = 'german_title' THEN a.old_value 
        ELSE p.german_title 
    END,
    p.german_description = CASE 
        WHEN a.column_name = 'german_description' THEN a.old_value 
        ELSE p.german_description 
    END;
```

## Best Practices

### 1. Pre-Translation Checklist
- [ ] Backup database
- [ ] Test with small batch first
- [ ] Verify audit logging works
- [ ] Check available disk space for logs
- [ ] Confirm translation requirements

### 2. During Translation
- Monitor server logs in real-time
- Check database performance metrics
- Verify translations are being saved
- Watch for any errors or rollbacks

### 3. Post-Translation
- Review sample translations
- Check audit logs for completeness
- Verify no data corruption
- Document any issues encountered
- Update progress tracking

### 4. Security Practices
- Rotate database password regularly
- Review audit logs weekly
- Keep MCP server updated
- Monitor for unusual activity
- Test recovery procedures

## Conclusion

The Translation MCP Server provides a secure, auditable way for AI to translate database content. By following the principle of least privilege and implementing multiple layers of security, it ensures your data remains safe while enabling powerful AI-assisted translation workflows.

Key takeaways:
- **Security First**: Multiple layers protect your data
- **Full Audit Trail**: Every change is logged
- **Fail Safe**: Transactions ensure consistency
- **Flexible**: Configure exactly what can be translated
- **Scalable**: Handles small to large translation jobs

For questions or issues, refer to the troubleshooting section or review the audit logs for detailed information about any problems.
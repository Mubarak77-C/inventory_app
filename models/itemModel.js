// models/itemModel.js
const pool = require("../db/pool");
// const pgvector = require("pgvector");

// models/itemModel.js
async function getAllItems(searchTerm = "") {
  let query = `
    SELECT items.*, categories.name AS category_name 
    FROM items 
    LEFT JOIN categories ON items.category_id = categories.id
  `;
  let params = [];

  if (searchTerm.trim() !== "") {
    query += ` WHERE items.name ILIKE $1`;
    params.push(`%${searchTerm}%`);
  }

  query += ` ORDER BY items.id DESC;`;

  const { rows } = await pool.query(query, params);
  return rows;
}

// New function to insert an item into the database and for semantic serach which pg vector added with embedding
async function insertItem(
  name,
  description,
  category_id,
  price,
  stock_count,
  embedding = null,
  is_weekend_special = false,
  weekend_discount_pct = 0,
  gst_rate = 0,
) {
  const sqlVector = embedding ? JSON.stringify(embedding) : null;
  const query = `
    INSERT INTO items (
      name,
      description,
      category_id,
      price,
      stock_count,
      embedding,
      is_weekend_special,
      weekend_discount_pct,
      gst_rate
    )
    VALUES ($1, $2, $3, $4, $5, $6::vector, $7, $8, $9)
    RETURNING *;
  `;
  const values = [
    name,
    description,
    category_id,
    price,
    stock_count,
    sqlVector,
    Boolean(is_weekend_special),
    Number(weekend_discount_pct) || 0,
    Number(gst_rate) || 0,
  ];
  const { rows } = await pool.query(query, values);
  return rows[0];
}

// models/itemModel.js (add this function to your existing exports)
async function getItemsByCategory(categoryId) {
  const query = `
    SELECT items.*, categories.name AS category_name 
    FROM items 
    LEFT JOIN categories ON items.category_id = categories.id
    WHERE items.category_id = $1;
  `;
  const { rows } = await pool.query(query, [categoryId]);
  return rows; // Returns an array of items belonging to this category
}

async function updateItem(
  id,
  name,
  description,
  category_id,
  price,
  stock_count,
  embedding = null,
  is_weekend_special = false,
  weekend_discount_pct = 0,
  gst_rate = 0,
) {
  const sqlVector = embedding ? JSON.stringify(embedding) : null;
  const query = `
    UPDATE items
    SET
      name = $1,
      description = $2,
      category_id = $3,
      price = $4,
      stock_count = $5,
      embedding = $6::vector,
      is_weekend_special = $7,
      weekend_discount_pct = $8,
      gst_rate = $9
    WHERE id = $10
    RETURNING *;
  `;
  const values = [
    name,
    description,
    category_id,
    price,
    stock_count,
    sqlVector,
    Boolean(is_weekend_special),
    Number(weekend_discount_pct) || 0,
    Number(gst_rate) || 0,
    id,
  ];
  const { rows } = await pool.query(query, values);
  return rows[0];
}

// Replace your current getItemById with this:
async function getItemById(id) {
  const query = `
    SELECT items.*, categories.name AS category_name 
    FROM items 
    LEFT JOIN categories ON items.category_id = categories.id
    WHERE items.id = $1;
  `;
  const { rows } = await pool.query(query, [id]);
  return rows[0]; // Return the single item object
}

async function deleteItem(id) {
  const query = "DELETE FROM items WHERE id = $1 RETURNING *;";
  const { rows } = await pool.query(query, [id]);
  return rows[0]; // Returns undefined if ID doesn't exist
}

// models/itemModel.js

// Fetch paginated items (with optional search filtering)
async function getPaginatedItems(searchTerm = "", limit = 10, offset = 0) {
  let query = `
    SELECT items.*, categories.name AS category_name 
    FROM items 
    LEFT JOIN categories ON items.category_id = categories.id
  `;
  let params = [];

  if (searchTerm.trim() !== "") {
    query += ` WHERE items.name ILIKE $1`;
    query += ` ORDER BY items.id DESC LIMIT $2 OFFSET $3;`;
    params = [`%${searchTerm}%`, limit, offset];
  } else {
    query += ` ORDER BY items.id DESC LIMIT $1 OFFSET $2;`;
    params = [limit, offset];
  }

  const { rows } = await pool.query(query, params);
  return rows;
}

// Count total items (for calculating total pages)
async function getTotalItemCount(searchTerm = "") {
  let query = `SELECT COUNT(*) FROM items`;
  let params = [];

  if (searchTerm.trim() !== "") {
    query += ` WHERE name ILIKE $1`;
    params.push(`%${searchTerm}%`);
  }

  const { rows } = await pool.query(query, params);
  return parseInt(rows[0].count, 10);
}

// Add these functions to models/itemModel.js

async function saveChatMessage(userMessage, aiResponse, snapshotData) {
  const query = `
    INSERT INTO chat_history (user_question, ai_response, snapshot_data) 
    VALUES ($1, $2, $3)
  `;
  await pool.query(query, [
    userMessage,
    aiResponse,
    JSON.stringify(snapshotData),
  ]);
}

async function getChatHistory(limit = 20) {
  const query = `
    SELECT * FROM chat_history 
    ORDER BY created_at ASC 
    LIMIT $1;
  `;
  const { rows } = await pool.query(query, [limit]);
  return rows;
}

async function clearChatHistory() {
  const query = `DELETE FROM chat_history;`;
  await pool.query(query);
}

async function semanticSearchItems(
  queryEmbedding,
  searchTerm,
  categoryId = "",
  maxPrice = "",
) {
  const vectorSql = JSON.stringify(queryEmbedding);
  const minSimilarity = 0.57;

  const params = [vectorSql, minSimilarity, `%${searchTerm.trim()}%`];
  let filterClauses = "";

  if (categoryId) {
    params.push(Number(categoryId));
    filterClauses += ` AND items.category_id = $${params.length}`;
  }

  if (maxPrice !== "" && !isNaN(Number(maxPrice))) {
    params.push(Number(maxPrice));
    filterClauses += ` AND items.price <= $${params.length}`;
  }

  const { rows } = await pool.query(
    `SELECT 
       items.*,
       categories.name AS category_name,
       1 - (items.embedding <=> $1::vector) AS similarity
     FROM items
     LEFT JOIN categories ON items.category_id = categories.id
     WHERE (
       (items.embedding IS NOT NULL AND (1 - (items.embedding <=> $1::vector)) >= $2)
       OR items.name ILIKE $3
       OR items.description ILIKE $3
     )
     ${filterClauses}
     ORDER BY similarity DESC NULLS LAST
     LIMIT 10`,
    params,
  );

  return rows;
}

async function getFilteredItems(
  searchTerm = "",
  categoryId = "",
  maxPrice = "",
  limit = 10,
  offset = 0,
) {
  const params = [];
  const conditions = [];

  if (searchTerm.trim() !== "") {
    params.push(`%${searchTerm.trim()}%`);
    conditions.push(
      `(items.name ILIKE $${params.length} OR items.description ILIKE $${params.length})`,
    );
  }

  if (categoryId) {
    params.push(Number(categoryId));
    conditions.push(`items.category_id = $${params.length}`);
  }

  if (maxPrice !== "" && !isNaN(Number(maxPrice))) {
    params.push(Number(maxPrice));
    conditions.push(`items.price <= $${params.length}`);
  }

  const whereSQL =
    conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  params.push(limit, offset);
  const limitIdx = params.length - 1;
  const offsetIdx = params.length;

  const { rows } = await pool.query(
    `SELECT items.*, categories.name AS category_name
     FROM items
     LEFT JOIN categories ON items.category_id = categories.id
     ${whereSQL}
     ORDER BY items.id DESC
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    params,
  );

  return rows;
}

async function getFilteredItemCount(
  searchTerm = "",
  categoryId = "",
  maxPrice = "",
) {
  const params = [];
  const conditions = [];

  if (searchTerm.trim() !== "") {
    params.push(`%${searchTerm.trim()}%`);
    conditions.push(
      `(items.name ILIKE $${params.length} OR items.description ILIKE $${params.length})`,
    );
  }

  if (categoryId) {
    params.push(Number(categoryId));
    conditions.push(`items.category_id = $${params.length}`);
  }

  if (maxPrice !== "" && !isNaN(Number(maxPrice))) {
    params.push(Number(maxPrice));
    conditions.push(`items.price <= $${params.length}`);
  }

  const whereSQL =
    conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const { rows } = await pool.query(
    `SELECT COUNT(*) AS count FROM items ${whereSQL}`,
    params,
  );

  return Number(rows[0].count);
}

async function getSimilarItems(itemId, limit = 3) {
  const { rows } = await pool.query(
    `SELECT 
       other.id,
       other.name,
       other.price,
       other.stock_count,
       categories.name AS category_name,
       1 - (other.embedding <=> target.embedding) AS similarity
     FROM items AS other
     CROSS JOIN (SELECT embedding FROM items WHERE id = $1) AS target
     LEFT JOIN categories ON other.category_id = categories.id
     WHERE other.id != $1
       AND other.embedding IS NOT NULL
       AND target.embedding IS NOT NULL
       AND (1 - (other.embedding <=> target.embedding)) >= 0.50
     ORDER BY other.embedding <=> target.embedding ASC
     LIMIT $2`,
    [itemId, limit],
  );
  return rows;
}

async function getInventorySummary() {
  const { rows } = await pool.query(`
    SELECT 
      COUNT(*)::int AS total_unique_items,
      COALESCE(SUM(stock_count), 0)::int AS total_units_in_stock,
      COALESCE(SUM(price * stock_count), 0)::numeric(12, 2) AS total_inventory_value,
      COUNT(*) FILTER (WHERE stock_count = 0)::int AS out_of_stock_count,
      COUNT(*) FILTER (WHERE stock_count > 0 AND stock_count <= 5)::int AS low_stock_count
    FROM items
  `);
  return rows[0];
}

async function ragSearchItems(queryEmbedding, searchTerm, limit = 15) {
  const vectorSql = JSON.stringify(queryEmbedding);
  const minSimilarity = 0.35; //  Conversational questions have lower cosine scores than short keywords, 0.45Looser cutoff so multi-topic questions catch all candidates

  const { rows } = await pool.query(
    `SELECT 
       items.*,
       categories.name AS category_name,
       1 - (items.embedding <=> $1::vector) AS similarity
     FROM items
     LEFT JOIN categories ON items.category_id = categories.id
     WHERE (items.embedding IS NOT NULL AND (1 - (items.embedding <=> $1::vector)) >= $2)
        OR items.name ILIKE $3
        OR items.description ILIKE $3
     ORDER BY similarity DESC NULLS LAST
     LIMIT $4`,
    [vectorSql, minSimilarity, `%${searchTerm.trim()}%`, limit],
  );

  return rows;
}

module.exports = {
  getAllItems,
  insertItem,
  getItemsByCategory,
  updateItem, // <-- Export update
  deleteItem, // <-- Export delete
  getItemById,
  getPaginatedItems,
  getTotalItemCount,
  saveChatMessage,
  getChatHistory,
  clearChatHistory,
  semanticSearchItems,
  getFilteredItems,
  getFilteredItemCount,
  getSimilarItems,
  getInventorySummary,
  ragSearchItems,
};

// Флаги функций: GET /api/flags.
// Функция включена только в превью Vercel. В продакшне и при любом другом
// значении VERCEL_ENV она выключена.

module.exports = function handler(/** @type {any} */ req, /** @type {ServerResponse} */ res) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify({ sortByDeadline: process.env.VERCEL_ENV === 'preview' }));
};

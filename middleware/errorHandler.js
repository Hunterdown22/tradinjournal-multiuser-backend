export function errorHandler(err, req, res, next) {
  console.error('❌ Error:', err.message);
  if (err.response?.data) console.error('Data:', err.response.data);

  if (err.response) {
    const status = err.response.status;
    const data = err.response.data;

    if (status === 451 || (data?.msg && data.msg.includes('restricted'))) {
      return res.status(451).json({
        error: 'GEO_RESTRICTED',
        message: 'Exchange not available in your region. Try Bybit/MEXC.'
      });
    }

    if (status === 401 || data?.code === -2014 || data?.code === -2015) {
      return res.status(401).json({
        error: 'INVALID_API_KEY',
        message: 'Invalid API key/secret. Please check and reconnect.'
      });
    }

    if (data?.code === -1021) {
      return res.status(400).json({
        error: 'TIMESTAMP_ERROR',
        message: 'Server time mismatch. Try again.'
      });
    }

    return res.status(status).json({
      error: 'EXCHANGE_ERROR',
      message: data?.msg || data?.message || 'Exchange API error'
    });
  }

  if (err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT') {
    return res.status(503).json({
      error: 'NETWORK_ERROR',
      message: 'Could not reach exchange.'
    });
  }

  res.status(err.status || 500).json({
    error: err.name || 'INTERNAL_ERROR',
    message: err.message || 'Something went wrong'
  });
}

export function notFoundHandler(req, res) {
  res.status(404).json({
    error: 'NOT_FOUND',
    message: `${req.method} ${req.path} not found`
  });
}

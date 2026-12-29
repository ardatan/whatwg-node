process.send('ready');
process.on('message', message => {
  if (message === 'exit') {
    process.exit(7);
  }
  if (message === 'env') {
    process.send(process.env['BENCH_TEST_ENV']);
    return;
  }
  process.send(message);
});

process.send('ready');
process.on('message', message => {
  if (message === 'exit') {
    process.exit(7);
  }
  process.send(message);
});

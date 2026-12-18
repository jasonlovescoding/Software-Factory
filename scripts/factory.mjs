if(process.argv.length>2) {
  process.env.FACTORY_HOME??='.local/autonomy';
  await import('./autonomy.mjs');
} else (await import('../src/autonomy/workspace.mjs')).launch();

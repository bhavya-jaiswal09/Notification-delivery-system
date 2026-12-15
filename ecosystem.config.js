export default {
  apps: [
    {
      name: "notification-api",
      script: "src/server.js",
      instances: 1,
      exec_mode: "fork",
      env: { NODE_ENV: "production" }
    },
    {
      name: "notification-outbox",
      script: "src/outbox/publisher.js",
      instances: 1,
      exec_mode: "fork",
      env: { NODE_ENV: "production" }
    },
    {
      name: "notification-worker",
      script: "src/queues/workers/index.js",
      instances: 1,
      exec_mode: "fork",
      env: { NODE_ENV: "production" }
    },
    {
      name: "notification-scheduler",
      script: "src/modules/schedules/scheduler.runner.js",
      instances: 1,
      exec_mode: "fork",
      env: { NODE_ENV: "production" }
    }
  ]
};

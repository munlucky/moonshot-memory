import { config } from 'zod/v4/core'

// The protocol library would generate and compile a parser for each message type at its first message.
// A connection sees few messages, so the plain parser with the same results is ready sooner.
// A schema reads this setting once, while it is made. Import this file before the protocol library.
config({jitless:true})

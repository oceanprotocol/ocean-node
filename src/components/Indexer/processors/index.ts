import { OceanNodeConfig } from '../../../@types'
import { BaseEventProcessor } from './BaseProcessor'

export * from './DispenserActivatedEventProcessor.js'
export * from './DispenserCreatedEventProcessor.js'
export * from './DispenserDeactivatedEventProcessor.js'
export * from './ExchangeActivatedEventProcessor.js'
export * from './ExchangeCreatedEventProcessor.js'
export * from './ExchangeDeactivatedEventProcessor.js'
export * from './ExchangeRateChangedEventProcessor.js'
export * from './MetadataEventProcessor.js'
export * from './MetadataStateEventProcessor.js'
export * from './OrderReusedEventProcessor.js'
export * from './OrderStartedEventProcessor.js'
export * from './NewAccessListEventProcessor.js'
export * from './AddressAddedEventProcessor.js'
export * from './AddressRemovedEventProcessor.js'
export * from './EscrowEventProcessor.js'
export * from './SubsidyEventProcessor.js'
export * from './BaseProcessor.js'

export type ProcessorConstructor = new (
  chainId: number,
  config: OceanNodeConfig
) => BaseEventProcessor

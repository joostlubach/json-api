import { MapBuilder, wrapArray } from '@mosdev/ytil'
import Document from './Document'
import JSONAPI from './JSONAPI'
import RequestContext from './RequestContext'
import { EntityToDocumentOptions, Linkage } from './types'

export default class IncludeCollector<Entity, Query> {

  constructor(
    private readonly jsonAPI: JSONAPI<Entity, Query, any>,
    private readonly context: RequestContext,
  ) {}

  private readonly collected = new Map<string, Document<unknown>[]>()

  /**
   * Wraps a bunch of models of different resource types and converts them to a list of documents.
   */
  public async wrap(models: Entity[], options: EntityToDocumentOptions = {}) {
    const byResource = MapBuilder.groupBy(models, entity => {
      const name = this.jsonAPI.nameForEntity(entity)
      return this.jsonAPI.registry.resourceForEntity(name)
    })

    const collected: Document<unknown>[] = []
    for (const [resource, models] of byResource) {
      const adapter = this.jsonAPI.adapter(resource, this.context)
      const documents = await Promise.all(models.map(entity => (
        resource.entityToDocument(entity, adapter, this.context, options)
      )))
      collected.push(...documents)
    }

    return collected
  }

  /**
   * 
   * @param base The base documents to start from.
   * @param expressions The include expression.
   */
  public async collect(base: Document<unknown>[], expressions: string[]) {
    const collected: Document<unknown>[] = []

    // Mark all of these as collected so they are excluded from includes.
    this.markCollected(base)

    for (const expression of expressions) {
      await this.collectOne(base, expression, collected)
    }

    return collected
  }

  private async collectOne(base: Document<unknown>[], expression: string, collected: Document<unknown>[]) {
    const [head, ...tail] = expression.split('+')

    // Find the relationships for all base documents.
    const linkages = this.collectRelatedLinkages(base, head)

    // Split linkages by type (relationships can be polymorphic).
    const documents = await this.collectDocuments(linkages)

    // Add the newly collected documents to the collected array. Skip any previously collected documents
    // (including base documents, which are marked before the loop starts).
    const isTracked = (doc: Document<unknown>) => this.collected.get(doc.resource.type)?.some(d => d.id === doc.id) ?? false
    collected.push(...documents.filter(doc => !isTracked(doc)))

    // Mark all of these as collected.
    this.markCollected(documents)

    // Drill down into the expression from here if there are more parts.
    if (tail.length > 0) {
      await this.collectOne(documents, tail.join('+'), collected)
    }
  }

  private collectRelatedLinkages(documents: Document<unknown>[], name: string): Array<[Linkage<unknown>, boolean]> {
    const collected = new Map<string, [Linkage<unknown>, boolean]>()

    for (const document of documents) {
      const relationship = document.resource.relationships[name]
      const data = document.relationships[name]?.data ?? null
      if (data == null) { continue }

      const detail = relationship == null ? false : relationship.plural ? false : true

      for (const linkage of wrapArray(data)) {
        const key = `${linkage.type}:${linkage.id}`
        const existing = collected.get(key)
        collected.set(key, [linkage, existing?.[1] || detail])
      }
    }
    return Array.from(collected.values())
  }

  private async collectDocuments(linkages: Array<[Linkage<unknown>, boolean]>): Promise<Document<unknown>[]> {
    const byType = MapBuilder.groupBy(linkages, it => it[0].type)
    const documents: Document<unknown>[] = []

    for (const [type, linkages] of byType) {
      const resource = this.jsonAPI.registry.get(type)
      if (resource == null) { continue }

      const adapter = resource.adapter(this.context.clone(true))

      // Find out which IDs we need to fetch.
      const existing: Document<unknown>[] = []
      const newIDs: unknown[] = []
      const details = new Map<string, boolean>()
      for (const [linkage, detail] of linkages) {
        const document = this.collected.get(type)?.find(it => it.id === linkage.id)
        if (document == null || (detail && !document.detail)) {
          newIDs.push(linkage.id)
          details.set(`${linkage.type}:${linkage.id}`, detail)
        } else {
          existing.push(document)
        }
      }

      documents.push(...existing)

      if (newIDs.length > 0) {
        const query = await resource.applyFilters(adapter.query(), {id: newIDs}, adapter, this.context)
        const response = await adapter.list(query, {collectingIncludes: true})
        for (const entity of response.data) {
          const detail = details.get(`${resource.type}:${entity.id}`) ?? false
          const document = await resource.entityToDocument(entity, adapter, this.context, {detail})
          documents.push(document)
        }
      }
    }

    return documents
  }

  private markCollected(documents: Document<unknown>[]) {
    for (const doc of documents) {
      if (doc.id == null) { continue }

      const ids = MapBuilder.setDefault(this.collected, doc.resource.type, [])
      ids.push(doc)
    }
  }

}

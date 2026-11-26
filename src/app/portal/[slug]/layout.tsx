import { notFound, redirect } from 'next/navigation'
import { createAdminClient } from '@/lib/supabase/admin'
import { PortalNav } from '@/components/portal/PortalNav'
import { PortalFooter } from '@/components/portal/PortalFooter'

export default async function PortalLayout({
  children,
  params,
}: {
  children: React.ReactNode
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  const admin = createAdminClient()

  const { data: client } = await admin
    .from('clients')
    .select('partner1_name, partner2_name, grove_link')
    .eq('portal_slug', slug)
    .single()

  if (!client) notFound()

  // Jeff has moved this couple to the new portal in Grove: their old link takes them to their new one.
  // Grove sets and clears grove_link from the switch on the couple's job.
  if (client.grove_link && /^[a-f0-9]{64}$/.test(client.grove_link)) redirect(`/portal/${client.grove_link}`)

  const partnerNames = `${client.partner1_name} & ${client.partner2_name}`

  return (
    <div className="min-h-screen" style={{ background: '#ffffff' }}>
      <PortalNav slug={slug} partnerNames={partnerNames} />
      <main className="max-w-5xl mx-auto px-6 py-12">
        {children}
      </main>
      <PortalFooter />
    </div>
  )
}

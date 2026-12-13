import { sleep } from 'n8n-workflow';
import { describeIfCreds, makeDemoClient } from './harness';
import type { CapitalClient } from '../../transport';

interface Confirmation {
	dealStatus?: string;
	dealId?: string;
	affectedDeals?: Array<{ dealId: string; status?: string }>;
	rejectReason?: string;
}

interface OpenPosition {
	position: { dealId: string };
	market: { epic: string };
}

interface WorkingOrder {
	workingOrderData: { dealId: string };
	marketData: { epic: string };
}

describeIfCreds('integration: trading round-trip on demo', () => {
	let client: CapitalClient;
	let epic: string;
	let size: number;
	/** Everything that was on the account before this suite ran. None of it may be touched. */
	let positionsBefore: string[];
	let ordersBefore: string[];

	const positionIds = async (): Promise<string[]> => {
		const data = (await client.request('GET', '/positions')) as { positions?: OpenPosition[] };
		return (data.positions ?? []).map((p) => p.position.dealId);
	};

	const orderIds = async (): Promise<string[]> => {
		const data = (await client.request('GET', '/workingorders')) as { workingOrders?: WorkingOrder[] };
		return (data.workingOrders ?? []).map((o) => o.workingOrderData.dealId);
	};

	/**
	 * The deal a request created, read from its own confirmation. Never "the first deal
	 * on this EPIC": the account may hold other positions and orders on the same market.
	 */
	const confirmedDealId = async (dealReference: string): Promise<string> => {
		for (let attempt = 0; attempt < 20; attempt++) {
			const confirmation = (await client.request(
				'GET',
				`/confirms/${encodeURIComponent(dealReference)}`,
			)) as Confirmation;
			if (confirmation.dealStatus === 'REJECTED') {
				throw new Error(`The broker rejected the request: ${confirmation.rejectReason ?? 'no reason given'}`);
			}
			if (confirmation.dealStatus === 'ACCEPTED') {
				const dealId = confirmation.affectedDeals?.[0]?.dealId ?? confirmation.dealId;
				if (!dealId) throw new Error('The confirmation names no deal');
				return dealId;
			}
			await sleep(500);
		}
		throw new Error(`No confirmation for ${dealReference} within 10 seconds`);
	};

	beforeAll(async () => {
		client = makeDemoClient()!;
		positionsBefore = await positionIds();
		ordersBefore = await orderIds();

		// A market that trades around the clock, so the suite also runs at weekends.
		const found = (await client.request('GET', '/markets', { qs: { searchTerm: 'bitcoin' } })) as {
			markets?: Array<{ epic: string; marketStatus?: string }>;
		};
		const tradeable = (found.markets ?? []).find((m) => m.marketStatus === 'TRADEABLE');
		if (!tradeable) throw new Error('No tradeable market found for the trading round-trip');
		epic = tradeable.epic;

		const details = (await client.request('GET', `/markets/${encodeURIComponent(epic)}`)) as {
			dealingRules?: { minDealSize?: { value?: number } };
		};
		size = details.dealingRules?.minDealSize?.value ?? 1;
	});

	afterAll(async () => {
		// Whatever happened above, nothing that was there before may be gone.
		const positionsAfter = await positionIds();
		const ordersAfter = await orderIds();
		expect(positionsAfter).toEqual(expect.arrayContaining(positionsBefore));
		expect(ordersAfter).toEqual(expect.arrayContaining(ordersBefore));
	});

	it('opens then closes a minimum-size position, and only that one', async () => {
		const opened = (await client.request('POST', '/positions', {
			body: { epic, direction: 'BUY', size },
		})) as { dealReference?: string };
		expect(opened.dealReference).toBeTruthy();

		const dealId = await confirmedDealId(opened.dealReference!);
		expect(positionsBefore).not.toContain(dealId);
		expect(await positionIds()).toContain(dealId);

		const closed = (await client.request('DELETE', `/positions/${encodeURIComponent(dealId)}`)) as {
			dealReference?: string;
		};
		expect(closed.dealReference).toBeTruthy();
		await confirmedDealId(closed.dealReference!);

		expect(await positionIds()).not.toContain(dealId);
	});

	it('creates then cancels a working order, and only that one', async () => {
		// A STOP order far from market so it won't fill.
		const created = (await client.request('POST', '/workingorders', {
			body: { epic, direction: 'BUY', size, type: 'STOP', level: 999999 },
		})) as { dealReference?: string };
		expect(created.dealReference).toBeTruthy();

		const dealId = await confirmedDealId(created.dealReference!);
		expect(ordersBefore).not.toContain(dealId);
		expect(await orderIds()).toContain(dealId);

		const cancelled = (await client.request('DELETE', `/workingorders/${encodeURIComponent(dealId)}`)) as {
			dealReference?: string;
		};
		expect(cancelled.dealReference).toBeTruthy();
		await confirmedDealId(cancelled.dealReference!);

		expect(await orderIds()).not.toContain(dealId);
	});
});
